import { describe, expect, it, vi } from "vitest";
import {
  createCompetitionAdapter, FitDuelEngine, type CompetitionRepMessage,
  type FitDuelEngineOptions, type RepEvent,
} from "../src/index";
import cases from "../../tests/fixtures/pushup.v1.json";
import { browser, match } from "../../rulesets/pushup.v1.json";

const detector = vi.hoisted(() => ({ detectForVideo: vi.fn(), close: vi.fn() }));
const createDetector = vi.hoisted(() => vi.fn());
vi.mock("../src/visionAssets", () => ({
  loadVisionAssets: async () => ({ fileset: {}, modelAssetBuffer: new Uint8Array(), release() {} }),
}));
vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: async () => ({}) },
  PoseLandmarker: { createFromOptions: createDetector },
}));

async function session(options: FitDuelEngineOptions = { smootherAlpha: 1 }) {
  const events: RepEvent[] = [];
  createDetector.mockResolvedValue(detector);
  const engine = await FitDuelEngine.create({
    ...options,
    onRepEvent: event => {
      events.push(event);
      options.onRepEvent?.(event);
    },
  });
  let ms = 0;
  const video = { videoWidth: 500, videoHeight: 500 };
  function frame(angle = 170, { ankle = 1, vertical = false, delta = 100, back = 180 } = {}) {
    const radians = angle * Math.PI / 180;
    const joints = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
    function joint(i: number, x: number, y: number, visibility = 1) {
      joints[i] = { x, y, visibility };
    }
    joint(11, .1, .2);
    joint(13, .1, .4);
    joint(15, .1 + .2 * Math.sin(radians), .4 - .2 * Math.cos(radians));
    joint(23, vertical ? .1 : .5, vertical ? .5 : .2);
    const leg = (180 - back) * Math.PI / 180;
    joint(27, vertical ? .1 : .5 + .4 * Math.cos(leg), vertical ? .8 : .2 + .4 * Math.sin(leg), ankle);
    detector.detectForVideo.mockReturnValue({ landmarks: angle ? [joints] : [] });
    ms += delta;
    return engine.processVideoFrame(video as HTMLVideoElement, ms);
  }
  function hold() {
    for (let i = 0; i < 15; i++) frame(170, { back: 175 });
    expect(frame(170, { back: 175 }).appState).toBe("TRACKING");
  }
  return { frame, hold, events, video, engine, get timeMs() { return ms; } };
}

async function competition(options: Pick<FitDuelEngineOptions, "onRepEvent"> = {}) {
  const run = await session({ ...options, mode: "competition" });
  run.hold();
  const goAtMs = run.timeMs + 100;
  run.engine.startRound({ goAtMs });
  return Object.assign(run, { goAtMs });
}

describe("v1 measurement settings", () => {
  it("uses the v1 visibility boundary and smoothing weight on actual engine frames", async () => {
    const { frame } = await session({});
    expect(createDetector).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      runningMode: "VIDEO",
      numPoses: browser.maxPoses,
      minPoseDetectionConfidence: browser.minPoseDetectionConfidence,
      minTrackingConfidence: browser.minTrackingConfidence,
    }));
    expect(frame(170, { ankle: 0.49 }).detected).toBe(false);
    expect(frame(170, { ankle: browser.visibility.minInclusive }).detected).toBe(true);
    expect(frame(90).elbowAngle).toBeCloseTo(170 + (90 - 170) * browser.geometry.angleEmaAlpha);
  });

  it("isolates solo settings from competition calibration and smoothing", async () => {
    const solo = await session({ mode: "solo", smootherAlpha: 1, calibrationHoldSeconds: 0.1 });
    solo.frame();
    expect(solo.frame().appState).toBe("TRACKING");
    expect(solo.frame(90).elbowAngle).toBeCloseTo(90);

    const match = await session({ mode: "competition" });
    match.frame();
    expect(match.frame().calibrationProgress).toBeCloseTo(100 / browser.calibration.continuousHoldMs);
    expect(match.frame(90).elbowAngle).toBeCloseTo(138);
  });

  it("rejects competition overrides even from JavaScript before creating a detector", async () => {
    createDetector.mockClear();
    // @ts-expect-error Competition cannot override smoothing.
    await expect(FitDuelEngine.create({ mode: "competition", smootherAlpha: 1 })).rejects.toThrow("solo");
    // @ts-expect-error Competition cannot shorten calibration.
    await expect(FitDuelEngine.create({ mode: "competition", calibrationHoldSeconds: .1 })).rejects.toThrow("solo");
    expect(createDetector).not.toHaveBeenCalled();
  });

  it.each([{ smootherAlpha: 0 }, { smootherAlpha: 1.1 }, { calibrationHoldSeconds: NaN },
    { calibrationHoldSeconds: -1 }])("rejects invalid solo settings %o", async options => {
    await expect(FitDuelEngine.create(options)).rejects.toThrow(RangeError);
  });

  it.each([[0, 480], [640, 0], [-1, 480], [640, -1], [NaN, 480], [640, Infinity]])(
    "skips inference for %d × %d and treats the frame as unreliable", async (videoWidth, videoHeight) => {
      const { frame, hold, events, video } = await session();
      hold();
      frame(90);
      Object.assign(video, { videoWidth, videoHeight });
      detector.detectForVideo.mockClear();
      expect(frame()).toMatchObject({ detected: false, elbowAngle: null, backAngle: null });
      expect(detector.detectForVideo).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      Object.assign(video, { videoWidth: 500, videoHeight: 500 });
      expect(frame(170, { delta: 151 }).rep.count).toBe(0);
      expect(events).toHaveLength(0);
    },
  );
});

describe("D3 · completed attempts and local form summary", () => {
  it.each([
    { angle: 90, back: 170, reasons: [], cue: "Good rep!" },
    { angle: 120, back: 170, reasons: ["shallow"], cue: "Go lower" },
    { angle: 90, back: 162, reasons: ["back_form"], cue: "Keep your back and hips straight" },
    { angle: 120, back: 162, reasons: ["back_form", "shallow"], cue: "Keep your back and hips straight" },
  ])("reports $reasons for elbow $angle and back $back, with one live cue", async row => {
    const { frame, hold, engine, events } = await session();
    hold();
    frame(row.angle, { back: row.back });
    frame(row.angle, { back: row.back }); // Repeated faults count once.
    frame(0);
    frame(row.angle, { back: 175, delta: 150 }); // Prior faults survive recovery.
    expect(events).toHaveLength(0);
    const top = frame();
    frame(); // Staying at the top cannot duplicate the event.
    expect(events).toHaveLength(1);
    const valid = row.reasons.length === 0;
    expect(events[0]).toMatchObject({ repCompleted: true, valid, invalidReasons: row.reasons });
    expect(top.rep.count).toBe(Number(valid));
    expect(top.rep.feedback).toBe(row.cue);
    expect(engine.formSummary).toEqual({
      completed: 1, valid: Number(valid), invalid: Number(!valid),
      shallow: Number(row.angle === 120), back_form: Number(row.back === 162),
      both: Number(row.reasons.length === 2), formAccuracy: Number(valid),
    });
  });

  it("reconciles 35 completed attempts with overlapping faults and excludes cancellations", async () => {
    const { frame, hold, engine, events } = await session();
    hold();
    const empty = engine.formSummary;
    for (let i = 0; i < 30; i++) {
      frame(90);
      frame();
    }
    const beforeFaults = engine.formSummary;
    for (const [angle, back] of [[120, 170], [120, 170], [90, 162], [120, 162], [120, 162]] as const) {
      frame(angle, { back });
      frame();
    }
    frame(120, { back: 162 });
    frame(0);
    frame(170, { delta: 151 });
    frame(80);
    frame(170, { delta: 501 });
    frame(120, { back: 162 }); // Still incomplete at the end.
    expect(events).toHaveLength(35);
    expect(empty).toMatchObject({ completed: 0, formAccuracy: null });
    expect(beforeFaults).toMatchObject({ completed: 30, formAccuracy: 1 });
    expect(engine.formSummary).toEqual({
      completed: 35, valid: 30, invalid: 5, shallow: 4, back_form: 3, both: 2, formAccuracy: 30 / 35,
    });
  });

  it("excludes interrupted attempts and preserves earlier results across realignment", async () => {
    const { frame, hold, events, engine } = await session();
    hold();
    frame(120, { back: 162 });
    frame(80, { vertical: true });
    frame();
    expect(events).toHaveLength(0);
    expect(engine.formSummary.formAccuracy).toBeNull();
    frame(90);
    frame(170, { back: 162 }); // Failure on the return frame only.
    frame(120, { back: 162 });
    engine.realign();
    hold();
    frame(90);
    frame();
    expect(events.map(e => e.invalidReasons)).toEqual([["back_form"], []]);
    expect(engine.formSummary).toEqual({
      completed: 2, valid: 1, invalid: 1, shallow: 0, back_form: 1, both: 0, formAccuracy: 0.5,
    });
  });

  it("reports both faults locally without adding them to round status or duplicating an invalid rep", async () => {
    const { frame, engine, events } = await competition();
    frame();
    for (let i = 0; i < 6; i++) frame(120, { back: 150 });
    for (let i = 0; i < 6; i++) frame();
    const top = frame();
    expect(events).toHaveLength(1);
    expect(events[0]?.invalidReasons).toEqual(["back_form", "shallow"]);
    expect(top.round).toEqual({ phase: "live", elapsedMs: 1300, completed: 1, valid: 0, invalid: 1 });
    expect(engine.formSummary).toMatchObject({ back_form: 1, shallow: 1, both: 1, formAccuracy: 0 });
  });
});

describe("D4 · competition round start", () => {
  it.each(cases.roundStart)("$name", async ({ topMs, elbow, back, score }) => {
    const { frame, events } = await competition();
    const first = frame(elbow, { delta: 100 + topMs, back });
    expect(first.round).toEqual({
      phase: topMs < 0 ? "countdown" : score ? "live" : "awaitingTop",
      elapsedMs: Math.max(0, topMs), completed: 0, valid: 0, invalid: 0,
    });
    if (topMs >= 0) {
      expect(first.elbowAngle).toBeCloseTo(elbow);
      expect(first.backAngle).toBeCloseTo(back);
      expect(first.rep.feedback).toBe(score ? "Go!" : "Return to the starting position");
    }
    // Use the actual competition filter for the full descent and return.
    for (let i = 0; i < 6; i++) frame(90);
    for (let i = 0; i < 6; i++) frame(170);
    const last = frame();
    expect(last.rep.count).toBe(score);
    expect(last.round).toMatchObject({ phase: "live", completed: score, valid: score, invalid: 0 });
    expect(events).toHaveLength(score);
  });

  it("ignores practice reps, resets both filters at GO and keeps session time separate", async () => {
    const run = await session({ mode: "competition" });
    run.hold();
    for (let i = 0; i < 6; i++) run.frame(80);
    for (let i = 0; i < 6; i++) run.frame();
    expect(run.frame().round?.phase).toBe("waiting");
    const goAtMs = run.timeMs + match.countdownMs;
    run.engine.startRound({ goAtMs });
    for (let i = 0; i < 29; i++) {
      const prep = run.frame(i < 8 || i > 20 ? 80 : 170, { back: 150 });
      expect(prep.rep).toMatchObject({ feedback: "Wait for GO", count: 0 });
      expect(prep.round?.completed).toBe(0);
    }
    const go = run.frame(170, { back: 175 });
    expect(go.appState).toBe("TRACKING");
    expect(go.elbowAngle).toBeCloseTo(170);
    expect(go.backAngle).toBeCloseTo(175);
    expect(go.round).toMatchObject({ phase: "live", elapsedMs: 0 });
    expect(run.events).toHaveLength(0);
    for (let i = 0; i < 6; i++) run.frame(80);
    let top = run.frame(170, { delta: 100.75 });
    for (let i = 0; i < 6 && !run.events.length; i++) top = run.frame();
    expect(run.events).toHaveLength(1);
    expect(run.events[0]).toMatchObject({
      timestamp: top.timestamp, roundElapsedMs: run.timeMs - goAtMs, valid: true,
    });
    expect(go.round?.completed).toBe(0); // Previous snapshots stay unchanged.
  });

  it("keeps time running through an early descent and credits only the next full rep", async () => {
    const { frame, engine, goAtMs, events } = await competition();
    frame(80, { delta: 99 });
    const down = frame(80, { delta: 1 });
    expect(down.rep.feedback).toBe("Return to the starting position");
    expect(down.round?.elapsedMs).toBe(0);
    expect(frame(80, { delta: 450 }).round).toMatchObject({ phase: "awaitingTop", elapsedMs: 450 });
    for (let i = 0; i < 6; i++) frame();
    expect(frame().round).toMatchObject({ phase: "live", completed: 0, invalid: 0 });
    expect(events).toHaveLength(0);
    for (let i = 0; i < 6; i++) frame(80);
    engine.startRound({ goAtMs }); // Redelivery cannot erase an active attempt.
    expect(() => engine.startRound({ goAtMs: goAtMs + 1 })).toThrow("already");
    for (let i = 0; i < 6; i++) frame();
    expect(frame().round).toMatchObject({ completed: 1, valid: 1, invalid: 0 });
    expect(events).toHaveLength(1);
  });

  it("ignores late and duplicate frames without rewinding the clock or calling the detector", async () => {
    const { frame, engine, goAtMs, video, events } = await competition();
    const live = frame(80, { delta: 110 });
    detector.detectForVideo.mockClear();
    for (const ts of [goAtMs - 1, goAtMs, goAtMs + 10]) {
      expect(engine.processVideoFrame(video as HTMLVideoElement, ts)).toEqual(live);
    }
    expect(detector.detectForVideo).not.toHaveBeenCalled();
    expect(frame(80).round).toMatchObject({ phase: "awaitingTop", elapsedMs: 110 });
    expect(events).toHaveLength(0);
  });

  it.each([{ ankle: 0.49 }, { vertical: true }])("requires a reliable plank at GO with %o", async input => {
    const { frame, events } = await competition();
    expect(frame(170, input).round?.phase).toBe("awaitingTop");
    expect(frame(170).round?.phase).toBe("live");
    expect(events).toHaveLength(0);
  });

  it("keeps the round clock running during recalibration and requires a fresh top", async () => {
    const { frame, events } = await competition();
    frame(90);
    const lost = frame(170, { delta: 1501, back: 175 });
    expect(lost.appState).toBe("ALIGN");
    expect(lost.round).toMatchObject({ phase: "awaitingTop", elapsedMs: 1501 });
    for (let i = 0; i < 14; i++) frame(170, { back: 175 });
    expect(frame(170, { back: 175 }).round).toMatchObject({ phase: "live", elapsedMs: 3001 });
    expect(events).toHaveLength(0);
  });

  it("closes at the buzzer and clears both valid and invalid totals at the next calibrated GO", async () => {
    const run = await competition();
    const { frame, events, engine, hold, goAtMs } = run;
    frame();
    for (const angle of [90, 120]) {
      for (let i = 0; i < 6; i++) frame(angle);
      for (let i = 0; i < 6; i++) frame();
    }
    expect(events.map(e => e.valid)).toEqual([true, false]);
    expect(engine.formSummary).toMatchObject({ shallow: 1, formAccuracy: 0.5 });
    while (run.timeMs < goAtMs + match.durationMs - 1000) frame();
    for (let i = 0; i < 6; i++) frame(80);
    for (let i = 0; i < 3; i++) frame();
    const buzzer = frame();
    expect(buzzer.round).toEqual({
      phase: "ended", elapsedMs: match.durationMs, completed: 2, valid: 1, invalid: 1,
    });
    expect(buzzer.rep.feedback).toBe("Round complete");
    expect(events).toHaveLength(2);
    engine.realign();
    const next = { goAtMs: goAtMs + match.durationMs + 1700 };
    expect(() => engine.startRound(next)).toThrow("calibration");
    hold();
    expect(() => engine.startRound({ goAtMs })).toThrow("calibration");
    engine.startRound(next);
    const newRound = frame();
    expect(newRound.round).toEqual({ phase: "live", elapsedMs: 0, completed: 0, valid: 0, invalid: 0 });
    expect(newRound.rep.count).toBe(0);
    expect(engine.formSummary).toEqual({
      completed: 0, valid: 0, invalid: 0, shallow: 0, back_form: 0, both: 0, formAccuracy: null,
    });
  });

  it("requires competition mode, a calibrated player and a finite GO time", async () => {
    const solo = await session();
    expect(() => solo.engine.startRound({ goAtMs: 1000 })).toThrow("competition");
    expect(solo.frame().round).toBeUndefined();
    const run = await session({ mode: "competition" });
    expect(() => run.engine.startRound({ goAtMs: 1000 })).toThrow("calibration");
    run.hold();
    for (const goAtMs of [-1, Infinity, NaN]) {
      expect(() => run.engine.startRound({ goAtMs })).toThrow(RangeError);
    }
    expect(() => run.frame(170, { delta: NaN })).toThrow(RangeError);
  });
});

describe("FD-02.5 · engine to competition adapter", () => {
  it.each([-0.25, 0, 0.25])("handles a return %f ms from the buzzer on the capture clock", async offset => {
    const { matchId, eventId, epoch } = cases.repMessage;
    const createEventId = vi.fn(() => eventId);
    const convert = createCompetitionAdapter({ matchId, epoch, createEventId });
    const messages: CompetitionRepMessage[] = [];
    const run = await competition({
      onRepEvent: event => {
        const message = convert(event);
        if (message) messages.push(message);
      },
    });
    const { frame, goAtMs } = run;
    frame(); // Qualify at GO.
    while (run.timeMs < goAtMs + match.durationMs - 1000) frame(170, { delta: 500 });
    for (let i = 0; i < 6; i++) frame(80);
    for (let i = 0; i < 3; i++) frame();
    expect(messages).toHaveLength(0);
    const top = frame(170, { delta: 100 + offset, ankle: 0.925 });
    expect(run.timeMs).toBe(goAtMs + match.durationMs + offset);
    if (offset < 0) {
      expect(top.timestamp).toBeGreaterThan(match.durationMs);
      expect(messages).toEqual([{
        v: 1, type: "rep", matchId, epoch, eventId, seq: 1,
        elapsedMs: 59_999, valid: true, confidenceBp: 9250, bottomCd: 8420, backCd: 18_000,
      }]);
      expect(createEventId).toHaveBeenCalledOnce();
    } else {
      expect(top.round?.phase).toBe("ended");
      expect(run.events).toHaveLength(0);
      expect(messages).toHaveLength(0);
      expect(createEventId).not.toHaveBeenCalled();
    }
  });
});

describe("tracking with synthetic poses", () => {
  it("uses bottom depth and the return frame's confidence and timestamp", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(90, { ankle: 0.7 });
    frame(80, { ankle: 0.6 });
    const top = frame(170, { ankle: 0.925 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      repCompleted: true, valid: true, confidence: 0.925, timestamp: top.timestamp,
    });
    expect(events[0]?.backAngle).toBeCloseTo(180);
    expect(events[0]?.elbowAngle).toBeCloseTo(80);
    expect(events[0]).not.toHaveProperty("roundElapsedMs");
  });

  it.each(cases.visibilityLoss)("D1 · $lossMs ms loss → $outcome", async row => {
    const { frame, hold, events } = await session();
    hold();
    frame(row.before, { back: row.back });
    expect(frame(0).rep.feedback).toContain("Lost tracking");
    frame(80, { ankle: 0.49, delta: 50 }); // No depth credit, no timer restart.
    expect(events).toHaveLength(0);
    frame(row.after, { delta: row.lossMs - 50 });
    const top = frame(160);
    expect(top.rep.count).toBe(row.outcome === "ok" ? 1 : 0);
    expect(events).toHaveLength(row.outcome === "cancel" ? 0 : 1);
    if (row.outcome === "cancel") return;
    expect(events[0]?.valid).toBe(row.outcome === "ok");
    expect(events[0]?.elbowAngle).toBeCloseTo(row.before);
    expect(events[0]?.invalidReasons).toEqual(row.outcome === "ok" ? [] : [row.outcome]);
  });

  it.each([150, 151])("D1 · checks a returning top after %i ms before crediting observed depth", async delta => {
    const { frame, hold, events } = await session();
    hold();
    frame(80);
    frame(170, { ankle: 0.49 });
    expect(events).toHaveLength(0);
    const top = frame(170, { delta });
    expect(top.rep.count).toBe(delta === 150 ? 1 : 0);
    expect(events).toHaveLength(top.rep.count);
    if (delta === 150) expect(events[0]?.elbowAngle).toBeCloseTo(80);
    frame(90);
    expect(frame().rep.count).toBe(top.rep.count + 1);
  });

  it("D1 · clears both filters on loss while retaining the observed minimum", async () => {
    const { frame, events } = await competition();
    frame(170, { back: 175 });
    for (let i = 0; i < 5; i++) frame(80, { back: 166 });
    const bottom = frame(80, { back: 166 });
    frame(0);
    const top = frame(170, { delta: 150 });
    expect(top.elbowAngle).toBeCloseTo(170);
    expect(top.backAngle).toBeCloseTo(180);
    expect(events[0]?.elbowAngle).toBeCloseTo(bottom.elbowAngle!);
    expect(top.rep.count).toBe(1);
  });

  it.each(cases.frameGaps)("D2 · applies the $ms ms gap boundary to a pending rep", async row => {
    const { frame, hold, events } = await session();
    hold();
    frame(90);
    const result = frame(170, { delta: row.ms });
    expect(result.appState).toBe(row.state);
    expect(result.rep.count).toBe(row.score);
    expect(events).toHaveLength(row.score);
    if (row.resetFilters) {
      expect(result.rep.feedback).toBe(row.state === "ALIGN" ? "Realign to resume" : "Tracking restored");
    }
  });

  it.each([...cases.frameGaps, { ms: 700, resetFilters: true }])(
    "D2 · checks both filters before processing the first frame after $ms ms", async row => {
      const { frame, events } = await competition();
      frame(170, { back: 175 });
      for (let i = 0; i < 25; i++) frame(90, { back: 150 });
      const top = frame(170, { delta: row.ms });
      expect(top.elbowAngle).toBeCloseTo(row.resetFilters ? 170 : 122);
      expect(top.backAngle).toBeCloseTo(row.resetFilters ? 180 : 162);
      expect(events).toHaveLength(0);
    },
  );

  it("D2 · requires a fresh top with a valid back after an interruption", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(90);
    frame();
    frame(80);
    expect(frame(90, { delta: 501 }).rep.feedback).toBe("Return to straight arms");
    expect(frame(170, { back: 162 }).rep.feedback).toBe("Return to straight arms");
    frame(80);
    expect(frame().rep).toMatchObject({ feedback: "Tracking restored", count: 1 });
    expect(events).toHaveLength(1);
    frame(90);
    expect(frame().rep.count).toBe(2);
    expect(events).toHaveLength(2);
  });

  it("applies the longer visibility loss across a shorter frame gap", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(90);
    frame(0);
    frame(0, { delta: 400 });
    expect(frame(170, { delta: 1101 }).appState).toBe("ALIGN");
    expect(events).toHaveLength(0);
  });

  it("discards a pending attempt and retains earned reps during manual realignment", async () => {
    const { engine, frame, hold, events } = await session();
    hold();
    frame(80);
    frame();
    frame(80);
    engine.realign();
    expect(frame().rep).toMatchObject({ count: 1, stage: "up", feedback: "Realign to resume" });
    hold();
    expect(frame().rep.count).toBe(1);
    expect(events).toHaveLength(1);
  });

  it("restarts alignment after a gap over 500 ms even when both frames qualify", async () => {
    const { frame } = await session();
    frame();
    expect(frame(170, { delta: 500 }).calibrationProgress).toBeCloseTo(1 / 3);
    expect(frame(170, { delta: 501 }).calibrationProgress).toBe(0);
  });

  it.each([1500, 1501])("checks continuous visibility loss at %i ms independently of frame gaps", async ms => {
    const { frame, hold } = await session();
    hold();
    frame(0);
    for (let i = 0; i < 3; i++) frame(0, { delta: 400 });
    const result = frame(170, { delta: ms - 1200 });
    expect(result.appState).toBe(ms > browser.tracking.recalibrateVisibilityLossMsExclusive
      ? "ALIGN" : "TRACKING");
  });

  it("requires an uninterrupted hold including visible ankles", async () => {
    const { frame } = await session();
    for (let i = 0; i < 14; i++) frame();
    expect(frame(170, { ankle: .2 }).detected).toBe(false);
    expect(frame().calibrationProgress).toBe(0);
    frame(0);
    expect(frame().calibrationProgress).toBe(0);
  });

  it("reports the minimum angle and rejects shallow attempts", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(120);
    expect(frame().rep.feedback).toContain("Go lower");
    frame(95);
    frame(75);
    expect(frame().rep.count).toBe(1);
    expect(events.map(e => e.valid)).toEqual([false, true]);
    expect(events[1]?.elbowAngle).toBeCloseTo(75);
  });

  it("cancels immediately on a visible plank break even during the visibility grace period", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(80);
    frame(0);
    expect(frame(80, { vertical: true }).rep.feedback).toContain("Not in plank");
    expect(frame(80).rep.feedback).toBe("Return to straight arms");
    expect(frame().rep.count).toBe(0);
    expect(events).toHaveLength(0);
    frame(80);
    expect(frame().rep.count).toBe(1);
  });

  it("recalibrates after a long frame gap and preserves the count", async () => {
    const { frame, hold } = await session();
    hold();
    frame(80);
    frame();
    expect(frame(170, { delta: 1600 }).appState).toBe("ALIGN");
    hold();
    expect(frame().rep.count).toBe(1);
  });
});
