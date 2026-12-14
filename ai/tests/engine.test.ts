import { describe, expect, it, vi } from "vitest";
import { FitDuelEngine, type RepEvent } from "../src/index";

const detector = vi.hoisted(() => ({ detectForVideo: vi.fn(), close: vi.fn() }));
vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: async () => ({}) },
  PoseLandmarker: { createFromOptions: async () => detector },
}));

async function session() {
  const events: RepEvent[] = [];
  const engine = await FitDuelEngine.create({ smootherAlpha: 1, onRepEvent: e => events.push(e) });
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
