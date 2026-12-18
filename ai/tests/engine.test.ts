import { describe, expect, it, vi } from "vitest";
import { FitDuelEngine, type RepEvent } from "../src/index";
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

async function session(options: { smootherAlpha?: number } = { smootherAlpha: 1 }) {
  const events: RepEvent[] = [];
  createDetector.mockResolvedValue(detector);
  const engine = await FitDuelEngine.create({
    ...options,
    onRepEvent: e => events.push(e),
  });
  let ms = 0;
  function frame(angle = 170, ankle = 1, vertical = false, delta = 100) {
    const radians = angle * Math.PI / 180;
    const joints = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
    function joint(i: number, x: number, y: number, visibility = 1) {
      joints[i] = { x, y, visibility };
    }
    joint(11, .1, .2);
    joint(13, .1, .4);
    joint(15, .1 + .2 * Math.sin(radians), .4 - .2 * Math.cos(radians));
    joint(23, vertical ? .1 : .5, vertical ? .5 : .2);
    joint(27, vertical ? .1 : .9, vertical ? .8 : .2, ankle);
    detector.detectForVideo.mockReturnValue({ landmarks: angle ? [joints] : [] });
    ms += delta;
    return engine.processVideoFrame({ videoWidth: 500, videoHeight: 500 } as HTMLVideoElement, ms);
  }
  function hold() {
    for (let i = 0; i < 15; i++) frame();
    expect(frame().appState).toBe("TRACKING");
  }
  return { frame, hold, events };
}

describe("solo tracking", () => {
  it("uses the v1 visibility boundary and smoothing weight on actual engine frames", async () => {
    const { frame } = await session({});
    expect(createDetector).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      runningMode: "VIDEO",
      numPoses: browser.maxPoses,
      minPoseDetectionConfidence: browser.minPoseDetectionConfidence,
      minTrackingConfidence: browser.minTrackingConfidence,
    }));
    expect(frame(170, 0.49).detected).toBe(false);
    expect(frame(170, browser.visibility.minInclusive).detected).toBe(true);
    expect(frame(90).elbowAngle).toBeCloseTo(170 + (90 - 170) * browser.geometry.angleEmaAlpha);
  });

  it("uses bottom depth and the return frame's confidence and timestamp", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(90, 0.7);
    frame(80, 0.6);
    const top = frame(170, 0.925);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      repCompleted: true, valid: true, confidence: 0.925, timestamp: top.timestamp,
    });
    expect(events[0]?.backAngle).toBeCloseTo(180);
    expect(events[0]?.elbowAngle).toBeCloseTo(80);
  });

  it.each(cases.frameGaps)("applies the $ms ms gap boundary to a pending rep", async row => {
    const { frame, hold, events } = await session();
    hold();
    frame(90);
    const result = frame(170, 1, false, row.ms);
    expect(result.appState).toBe(row.state);
    expect(result.rep.count).toBe(row.score);
    expect(events).toHaveLength(row.score);
  });

  it("restarts alignment after a gap over 500 ms even when both frames qualify", async () => {
    const { frame } = await session();
    frame();
    expect(frame(170, 1, false, 500).calibrationProgress).toBeCloseTo(1 / 3);
    expect(frame(170, 1, false, 501).calibrationProgress).toBe(0);
  });

  it.each([1500, 1501])("checks continuous visibility loss at %i ms independently of frame gaps", async ms => {
    const { frame, hold } = await session();
    hold();
    frame(0);
    for (let i = 0; i < 3; i++) frame(0, 1, false, 400);
    const result = frame(170, 1, false, ms - 1200);
    expect(result.appState).toBe(ms > browser.tracking.recalibrateVisibilityLossMsExclusive
      ? "ALIGN" : "TRACKING");
  });

  it("requires an uninterrupted hold including visible ankles", async () => {
    const { frame } = await session();
    for (let i = 0; i < 14; i++) frame();
    expect(frame(170, .2).detected).toBe(false);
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

  it("cancels a rep after a plank break or missing pose", async () => {
    const { frame, hold, events } = await session();
    hold();
    frame(80);
    frame(80, 1, true);
    frame(80);
    frame();
    frame(80);
    frame(0);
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
    expect(frame(170, 1, false, 1600).appState).toBe("ALIGN");
    hold();
    expect(frame().rep.count).toBe(1);
  });
});
