import { describe, expect, it, vi } from "vitest";
import { match, server } from "../../rulesets/pushup.v1.json";
import { repMessage } from "../../tests/fixtures/pushup.v1.json";
import { createCompetitionAdapter } from "../src/competitionAdapter";
import type { RepEvent } from "../src/types";

const { matchId, epoch, eventId } = repMessage;
const nextId = "a0000000-0000-4000-8000-000000000003";
const options = { matchId, epoch, createEventId: () => eventId };

function completion(overrides: Partial<RepEvent> = {}): RepEvent {
  return {
    repCompleted: true, valid: true, invalidReasons: [],
    confidence: 0.925, elbowAngle: 89.5, backAngle: 168,
    timestamp: 75_001, roundElapsedMs: 12_420.875,
    ...overrides,
  };
}

describe("FD-02.5 · competition messages", () => {
  it("matches the approved v1 example after the server has confirmed sequence six", () => {
    const convert = createCompetitionAdapter({ ...options, lastSeq: 6 });
    const message = convert(completion());
    expect(message).toEqual(repMessage);
    expect(Object.keys(message!)).toEqual(server.wire.fields);
    expect(JSON.parse(JSON.stringify(message))).toEqual(repMessage);
  });

  it("includes invalid completions and only reads the approved measurements", () => {
    const convert = createCompetitionAdapter(options);
    const local = {
      ...completion({ valid: false, invalidReasons: ["back_form", "shallow"] }),
      matchId: "ignored", seq: 99, epoch: 77, eventId: "ignored", elapsedMs: 1,
      playerId: "private", score: 99, formSummary: { both: 2 }, feedback: "private",
      get video(): never { throw new Error("Video must stay local"); },
      get landmarks(): never { throw new Error("Landmarks must stay local"); },
    };
    const message = convert(local);
    expect(message).toEqual({ ...repMessage, seq: 1, valid: false });
    expect(Object.keys(message!)).toEqual(server.wire.fields);
    expect(JSON.stringify(message)).not.toContain("back_form");
  });

  it("uses the same immutable message on redelivery and advances after both kinds of attempts", () => {
    const createEventId = vi.fn().mockReturnValueOnce(eventId).mockReturnValueOnce(nextId);
    const convert = createCompetitionAdapter({ ...options, createEventId });
    const first = completion({ valid: false, invalidReasons: ["shallow"] });
    const message = convert(first);
    expect(message).toMatchObject({ seq: 1, eventId, valid: false });
    expect(Object.isFrozen(message)).toBe(true);
    const second = convert(completion({ roundElapsedMs: 13_400 }));
    expect(second).toMatchObject({ seq: 2, eventId: nextId, valid: true });
    expect(convert(first)).toBe(message);
    expect(createEventId).toHaveBeenCalledTimes(2);
  });

  it("continues the player's sequence after reconnect and starts a new match at one", () => {
    const resume = createCompetitionAdapter({ ...options, epoch: 3, lastSeq: 7 });
    expect(resume(completion())).toMatchObject({ matchId, epoch: 3, seq: 8 });
    const rematch = createCompetitionAdapter({ ...options, matchId: nextId, epoch: 0 });
    expect(rematch(completion())).toMatchObject({ matchId: nextId, epoch: 0, seq: 1 });
  });

  it("uses fresh browser UUIDs when no replay ID generator is supplied", () => {
    const convert = createCompetitionAdapter({ matchId, epoch });
    const first = convert(completion());
    const second = convert(completion({ roundElapsedMs: 14_000 }));
    expect(first?.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second?.eventId).not.toBe(first?.eventId);
  });

  it.each([
    [0, 0], [0.999, 0], [12_420.999, 12_420], [match.durationMs - 0.001, 59_999],
  ])("floors capture time %f ms to %i without consulting session or send time", (roundElapsedMs, expected) => {
    const convert = createCompetitionAdapter(options);
    expect(convert(completion({ roundElapsedMs }))?.elapsedMs).toBe(expected);
  });

  it.each([
    [0, 0, 0, 0, 0, 0],
    [1, 180, 180, 10_000, 18_000, 18_000],
    [0.00005, 1.005, 160.005, 1, 101, 16_001],
    [0.92494999, 89.494999, 167.994999, 9249, 8949, 16799],
    [0.92495, 89.495, 167.995, 9250, 8950, 16800],
  ])("rounds %f confidence, %f° elbow and %f° back half up", (confidence, elbowAngle, backAngle, confidenceBp, bottomCd, backCd) => {
    const convert = createCompetitionAdapter(options);
    expect(convert(completion({ confidence, elbowAngle, backAngle }))).toMatchObject({
      confidenceBp, bottomCd, backCd,
    });
  });

  it("skips solo, unfinished, malformed and out-of-window input before assigning any ID or sequence", () => {
    const createEventId = vi.fn(() => eventId);
    const convert = createCompetitionAdapter({ ...options, createEventId });
    const solo = completion({ timestamp: 100 });
    delete solo.roundElapsedMs;
    expect(convert(solo)).toBeNull();
    expect(convert(completion({ repCompleted: false }))).toBeNull();
    for (const roundElapsedMs of [-0.001, match.durationMs, match.durationMs + 300]) {
      expect(convert(completion({ roundElapsedMs }))).toBeNull();
    }
    for (const field of ["confidence", "elbowAngle", "backAngle", "roundElapsedMs"]) {
      for (const value of [NaN, Infinity, -Infinity, -0.00001, "0", null]) {
        expect(convert({ ...completion(), [field]: value })).toBeNull();
      }
    }
    expect(convert(completion({ confidence: 1.000001 }))).toBeNull();
    expect(convert(completion({ elbowAngle: 180.00001 }))).toBeNull();
    expect(convert(completion({ backAngle: 180.00001 }))).toBeNull();
    // @ts-expect-error Check an untyped caller at the runtime boundary.
    expect(convert({ ...completion(), valid: 1 })).toBeNull();
    expect(createEventId).not.toHaveBeenCalled();
    expect(convert(completion())?.seq).toBe(1);
  });

  it("rejects malformed context and prevents sequence overflow", () => {
    expect(() => createCompetitionAdapter({ ...options, matchId: "bad" })).toThrow("UUID");
    for (const epoch of [-1, 1.5, NaN, Infinity, 2 ** 31]) {
      expect(() => createCompetitionAdapter({ ...options, epoch })).toThrow("epoch");
    }
    for (const lastSeq of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => createCompetitionAdapter({ ...options, lastSeq })).toThrow("sequence");
    }
    const convert = createCompetitionAdapter({ ...options, lastSeq: Number.MAX_SAFE_INTEGER });
    expect(() => convert(completion())).toThrow("exhausted");
  });

  it("rejects a malformed or reused UUID without leaving a sequence gap", () => {
    const createEventId = vi.fn()
      .mockReturnValueOnce("bad").mockReturnValueOnce(nextId)
      .mockReturnValueOnce(nextId.toUpperCase()).mockReturnValueOnce(eventId);
    const convert = createCompetitionAdapter({ ...options, createEventId });
    expect(() => convert(completion())).toThrow("UUID");
    expect(convert(completion())?.seq).toBe(1);
    expect(() => convert(completion())).toThrow("UUID");
    expect(convert(completion())?.seq).toBe(2);
  });
});
