import { describe, expect, it, vi } from "vitest";
import { FitDuelEngine, type FitDuelEngineOptions, type RepEvent } from "../src/index";
import cases from "../../tests/fixtures/pushup.v1.json";
import { browser } from "../../rulesets/pushup.v1.json";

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
    onRepEvent: e => events.push(e),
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
  return { frame, hold, events, video, engine };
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
    if (row.outcome === "back_form") expect(top.rep.feedback).toContain("back/hips");
    if (row.outcome === "shallow") expect(top.rep.feedback).toContain("Go lower");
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
    const { frame, hold, events } = await session({ mode: "competition" });
    hold();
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
      const { frame, hold, events } = await session({ mode: "competition" });
      hold();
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
