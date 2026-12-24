import { describe, expect, it } from "vitest";
import { LocalRoom, MockMatch, seats, type Seat } from "../src/duel/mockServer";
import type { CompetitionRepMessage } from "../src/competitionAdapter";

const go = 3_000;
const end = go + 60_000;
function ready() {
  const room = new MockMatch(0);
  for (const seat of seats) room.command(seat, "ready", room.snapshot(seat, 0), 0);
  return room;
}
function attempt(room: MockMatch, options: Partial<CompetitionRepMessage> = {}): CompetitionRepMessage {
  return {
    v: 1, type: "rep", eventId: crypto.randomUUID(), matchId: room.id, epoch: 1, seq: 1,
    elapsedMs: 0, valid: true, confidenceBp: 9250, bottomCd: 8950, backCd: 16800, ...options,
  };
}

describe("FD-06 room and clock", () => {
  it("admits only one second player with the local code, expiring at ten minutes", () => {
    const room = new LocalRoom(10);
    expect(room.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(room.join("wrong", 20)).toBeNull();
    expect(room.join(" " + room.code.toLowerCase(), 600_009)).toBeInstanceOf(MockMatch);
    expect(room.join(room.code, 600_009)).toBeNull();
    const expired = new LocalRoom(0);
    expect(expired.join(expired.code, 600_000)).toBeNull();
  });

  it("requires two current votes, ignores stale commands, and pins both UTC deadlines", () => {
    const room = new MockMatch(0);
    const initial = room.snapshot(1, 0);
    room.command(1, "ready", initial, 0);
    room.command(2, "ready", initial, 0);
    expect(room.snapshot(2, 1).state).toBe("preparing");
    room.command(2, "ready", room.snapshot(2, 1), 14_999);
    room.command(1, "leave", initial, 15_000);
    const countdown = room.snapshot(1, 17_998);
    expect(countdown.state).toBe("countdown");
    expect(Date.parse(countdown.startsAt!)).toBe(17_999);
    expect(Date.parse(countdown.endsAt!)).toBe(77_999);
    expect(room.snapshot(2, 17_999)).toMatchObject({
      state: "live", startsAt: countdown.startsAt, endsAt: countdown.endsAt,
    });
  });

  it("voids on timeout even if readiness arrives at the deadline", () => {
    const room = new MockMatch(0);
    room.command(1, "ready", room.snapshot(1, 0), 15_000);
    expect(room.snapshot(1, 16_000)).toMatchObject({ state: "void", result: { reason: "timeout" } });
  });

  it("voids before GO if readiness is lost", () => {
    const room = ready();
    room.disconnect(1, 1, go - 1);
    expect(room.snapshot(2, go).result).toMatchObject({ outcome: "void", reason: "cancelled" });
  });

  it("does not backdate a stale cancellation across GO", () => {
    const room = ready();
    room.command(1, "leave", room.snapshot(1, go - 1), go);
    expect(room.snapshot(1, go).state).toBe("live");
  });
});

describe("FD-06 receipts and finality", () => {
  it("rejects malformed fields and conflicting retries without consuming a sequence", () => {
    const room = ready();
    const rep = attempt(room);
    for (const extra of [{ bottomCd: NaN }, { confidenceBp: 10001 }, { score: 9 }, { eventId: "bad" }]) {
      expect(room.submit(1, { ...rep, ...extra }, go)).toBeNull();
    }
    expect(room.submit(1, rep, go)?.score).toBe(1);
    expect(room.submit(1, { ...rep, valid: false }, go)).toBeNull();
    expect(room.snapshot(1, go).ownLastSeq).toBe(1);
  });

  it("isolates receipts by player and match and consumes rejected sequence numbers once", () => {
    const room = ready();
    const first = attempt(room, { confidenceBp: 5000 });
    expect(room.submit(1, first, go - 1)).toBeNull();
    const ack = room.submit(1, first, go);
    expect(ack).toMatchObject({ seq: 1, score: 1, reason: "ok", accepted: true });
    expect(room.submit(1, first, go)).toEqual(ack);
    expect(room.submit(2, first, go)).toMatchObject({ score: 1 });
    expect(room.submit(1, { ...first, seq: 2 }, go)).toBeNull();
    expect(room.submit(1, attempt(room), go)).toBeNull();
    expect(room.submit(1, attempt(room, { seq: 3 }), go)).toBeNull();
    expect(room.submit(1, attempt(ready(), { seq: 2 }), go)).toBeNull();
    expect(room.submit(1, attempt(room, { seq: 2, elapsedMs: 500 }), go)).toBeNull();
    expect(room.submit(1, attempt(room, { seq: 2, valid: false, confidenceBp: 1 }), go))
      .toMatchObject({ reason: "local_invalid", score: 1 });
    expect(room.submit(1, attempt(room, { seq: 3, confidenceBp: 4999 }), go))
      .toMatchObject({ reason: "low_confidence", score: 1 });
    expect(room.submit(1, attempt(room, { seq: 4 }), go)).toMatchObject({ score: 2 });
    const view = room.snapshot(2, go);
    expect(view.ownLastSeq).toBe(1);
    expect(view.seats[0]).toEqual({ seat: 1, score: 2, ready: true, resumeBy: null });
  });

  it("closes play at the buzzer, reviews through +300 inclusive and freezes one receipt", () => {
    const room = ready();
    const rep = attempt(room, { elapsedMs: 59_999 });
    expect(room.submit(1, rep, end - 1)?.score).toBe(1);
    for (const ms of [0, 300]) {
      expect(room.submit(2, rep, end + ms)).toBeNull();
      expect(room.snapshot(1, end + ms).state).toBe("settling");
    }
    const receipt = room.snapshot(1, end + 301);
    expect(receipt.result).toMatchObject({ outcome: "win", resultId: room.id, scores: [1, 0] });
    room.command(1, "leave", receipt, end + 500);
    expect(room.submit(2, rep, end + 500)).toBeNull();
    expect(room.snapshot(1, end + 600).revision).toBe(receipt.revision);
    expect(room.snapshot(2, end + 600).result?.outcome).toBe("loss");
  });

  it("resolves a draw even if the tab sleeps through all deadlines", () => {
    const room = ready();
    expect(room.snapshot(1, end + 9000).result).toMatchObject({ outcome: "draw", ownDelta: null });
  });

  it("awards the opponent a win on live resignation regardless of score", () => {
    const room = ready();
    room.submit(1, attempt(room), go);
    room.command(1, "leave", room.snapshot(1, go), go);
    expect(room.snapshot(2, go).result).toMatchObject({ outcome: "win", reason: "resigned" });
  });

  it.each([
    [49_999, false, "disconnect", "loss"], [50_000, false, "score", "win"],
    [55_000, false, "score", "win"], [44_000, true, "both_offline", "void"],
    [55_000, true, "both_offline", "void"],
  ] as const)("applies dropout at %d with both absent=%s", (at, both, reason, outcome) => {
    const room = ready();
    room.submit(1, attempt(room), go);
    room.disconnect(1, 1, go + at);
    if (both) room.disconnect(2, 1, go + at);
    expect(room.reconnect(1, end + 301).result).toMatchObject({ reason, outcome });
  });

  it.each(seats)("fences replaced sockets and forbids offline attempts for seat %i", (seat: Seat) => {
    const room = ready();
    room.disconnect(seat, 1, go);
    const rep = attempt(room);
    expect(room.submit(seat, rep, go + 1)).toBeNull();
    const resumed = room.reconnect(seat, go + 9999);
    expect(resumed).toMatchObject({ ownEpoch: 2, ownLastSeq: 0, state: "live" });
    room.disconnect(seat, 1, go + 10_000);
    expect(room.submit(seat, rep, go + 10_000)).toBeNull();
    expect(room.submit(seat, { ...rep, epoch: 2 }, go + 10_000)?.accepted).toBe(true);
  });

  it("does not extend grace on duplicate loss and expires before a same-time return", () => {
    const room = ready();
    room.disconnect(2, 1, go);
    room.disconnect(2, 1, go + 9999);
    expect(room.reconnect(2, go + 10_000).result?.outcome).toBe("loss");
  });
});
