import { afterEach, describe, expect, it, vi } from "vitest";
import type { PoseLandmarker } from "@mediapipe/tasks-vision";
import { SoloCameraInput } from "../src/cameraInput";
import { Calibrator } from "../src/calibrator";
import { previewStatus } from "../src/posePreview";
import { PushupSession } from "../src/session";
import { decodePose } from "../replay/landmarks";
import suite from "../../tests/fixtures/replay.v1.json";

const video = { videoWidth: 640, videoHeight: 480 } as HTMLVideoElement;
const front = decodePose(suite.poses.frontTop, "front");
const side = decodePose(suite.poses.top, "side");
const none = { landmarks: [] };
function camera(dim = false) {
  const pixels = new Uint8ClampedArray(32*24*4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = dim ? 45 + i%10 : i%256;
  const context = () => ({ canvas: { width: 0, height: 0 }, filter: "none", drawImage: vi.fn(),
    getImageData: () => ({ data: pixels }) });
  const frame = context(), sample = context(), ctx = context();
  const buffers = [frame, sample, ctx];
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => buffers.shift() }) });
  const detect = vi.fn((): typeof front => none);
  const detector = { detectForVideo: detect } as unknown as PoseLandmarker;
  return { frame, sample, ctx, detect, detector };
}
afterEach(() => { vi.unstubAllGlobals(); });

describe("FD-02.9 · camera recovery", () => {
  it("keeps a solo hold across small angle fluctuations but requires an extended finish", () => {
    const solo = new Calibrator(1.5, true);
    const strict = new Calibrator();
    for (const c of [solo,strict]) {
      c.update(155,170,.9,true,0);
      c.update(141,170,.9,true,500);
      c.update(148,170,.9,true,1000);
      expect(c.update(144,170,.9,true,1500).calibrated).toBe(false);
    }
    expect(solo.update(149,170,.9,true,1600).calibrated).toBe(true);
    expect(strict.update(155,170,.9,true,1600).calibrated).toBe(false);
  });

  it("resets on sustained bending or any missing joint during calibration", () => {
    const c = new Calibrator(1.5, true);
    c.update(150,170,.9,true,0);
    for (let t=100;t<=1500;t+=100) c.update(134,170,.9,true,t);
    expect(c.update(150,170,.9,true,1600).progress).toBe(0);
    c.update(150,170,.49,true,2000);
    expect(c.update(150,170,.9,true,2100).progress).toBe(0);
  });

  it("keeps full framing when well lit and uses just one detector call per frame", () => {
    const { frame, sample, detect, detector } = camera();
    const cameraInput = new SoloCameraInput(false);
    detect.mockReturnValue(side);
    for (const t of [0,100,600,2200]) cameraInput.read(detector, video, t);
    expect(frame.drawImage.mock.calls).toEqual(Array(4).fill([video,0,0,640,480]));
    expect(sample.drawImage).toHaveBeenCalledWith(frame.canvas,160,120,320,240,0,0,32,24);
    expect(cameraInput.previewFrame).toBe(frame.canvas);
    expect(detect.mock.calls).toEqual([0,100,600,2200].map(t => [frame.canvas,t]));
  });

  it("enhances a low-contrast frame and frees the buffer on reset", () => {
    const { ctx, frame, sample, detect, detector } = camera(true);
    const cameraInput = new SoloCameraInput(false);
    cameraInput.read(detector, video, 5);
    expect(ctx.filter).toContain("brightness(");
    expect(ctx.drawImage).toHaveBeenCalledWith(frame.canvas,0,0,640,480,0,0,640,480);
    expect(cameraInput.previewFrame).toBe(frame.canvas);
    expect(frame.filter).toBe("none");
    expect(detect).toHaveBeenCalledWith(ctx.canvas,5);
    cameraInput.reset();
    for (const buffer of [frame, sample, ctx]) expect(buffer.canvas).toEqual({width:0,height:0});
  });

  it("recovers in a center crop, returns original coordinates and ignores extrapolated joints", () => {
    const { ctx, frame, detect, detector } = camera();
    const cameraInput = new SoloCameraInput(true);
    cameraInput.read(detector,video,0);
    cameraInput.read(detector,video,400);
    const crop = structuredClone(front);
    crop.landmarks[0]![15]!.x = 1.1;
    detect.mockReturnValue(crop);
    const result = cameraInput.read(detector,video,800);
    expect(ctx.drawImage).toHaveBeenCalledWith(frame.canvas,160,120,320,240,0,0,640,480);
    expect(cameraInput.previewFrame).toMatchObject({width:640,height:480});
    expect(result.landmarks[0]![11]!.x).toBeCloseTo(.575);
    expect(result.landmarks[0]![11]!.y).toBeCloseTo(.4);
    expect(result.landmarks[0]![15]!.visibility).toBe(0);
    expect(crop.landmarks[0]![15]!.visibility).toBe(1);
    cameraInput.read(detector,video,900);
    expect(detect).toHaveBeenLastCalledWith(frame.canvas,900);
  });

  it("resets crop and exposure at the new video dimensions", () => {
    const { frame, detect, detector } = camera();
    const input = new SoloCameraInput(true);
    for (const t of [0,400,800]) input.read(detector,video,t);
    const portrait = {videoWidth:480, videoHeight:640} as HTMLVideoElement;
    input.read(detector,portrait,900);
    expect(frame.canvas).toEqual({width:480,height:640});
    expect(frame.drawImage).toHaveBeenLastCalledWith(portrait,0,0,480,640);
    expect(detect).toHaveBeenLastCalledWith(frame.canvas,900);
  });

  it("retries unstable side wrists in grayscale only after repeated jumps, keeping the raw preview", () => {
    const { frame, ctx, detect, detector } = camera();
    const input = new SoloCameraInput(false);
    const jump = structuredClone(side);
    jump.landmarks[0]![15]!.x += .22;
    for (const [i, pose] of [side, jump, side, side].entries()) {
      detect.mockReturnValue(pose);
      const reading = input.read(detector, video, i*50);
      expect(reading.landmarks).toEqual(pose.landmarks);
      expect(detect.mock.calls[i]).toEqual([i < 3 ? frame.canvas : ctx.canvas, i*50]);
      expect(input.previewFrame).toBe(frame.canvas);
    }
    expect(ctx.filter).toBe("grayscale(1)");
    expect(frame.filter).toBe("none");
    input.reset();
    input.read(detector, video, 250);
    expect(detect).toHaveBeenLastCalledWith(frame.canvas,250);
  });

  it("does not change input for real torso movement, slow repositioning or front poses", () => {
    for (const mode of ["moving", "gap", "front"]) {
      const { frame, detect, detector } = camera();
      const input = new SoloCameraInput(mode === "front");
      const jump = structuredClone(side);
      jump.landmarks[0]![15]!.x += .22;
      if (mode === "moving") jump.landmarks[0]![11]!.y += .1;
      for (const [i, pose] of [side, jump, side, side].entries()) {
        detect.mockReturnValue(pose);
        const t = i * (mode === "gap" ? 300 : 50);
        input.read(detector,video,t);
        expect(detect).toHaveBeenLastCalledWith(frame.canvas,t);
      }
    }
  });

  it("helps a small centered front pose but preserves original screen geometry", () => {
    const { ctx, detect, detector } = camera();
    const input = new SoloCameraInput(true);
    const tiny = structuredClone(front);
    tiny.landmarks[0]!.forEach(p => { p.x=.5+(p.x-.5)*.23; p.y=.5+(p.y-.5)*.23; });
    detect.mockReturnValue(tiny);
    input.read(detector,video,0);
    const zoomed = structuredClone(tiny);
    zoomed.landmarks[0]!.forEach(p => { p.x=.5+(p.x-.5)*2; p.y=.5+(p.y-.5)*2; });
    detect.mockReturnValue(zoomed);
    const result = input.read(detector,video,100);
    expect(detect).toHaveBeenLastCalledWith(ctx.canvas,100);
    expect(result.landmarks[0]![11]!.x).toBeCloseTo(tiny.landmarks[0]![11]!.x);
    const session = new PushupSession({cameraView:"front"});
    for (let ms=0;ms<1500;ms+=100) session.processFrame(ms,640,480,()=>result);
    expect(session.processFrame(1500,640,480,()=>result).appState).toBe("TRACKING");
  });

  it("reports the first missing joint in each view and distinguishes an empty frame", () => {
    expect(previewStatus([],false)).toEqual(expect.objectContaining({hint:"",label:"Looking for you"}));
    const a = structuredClone(side.landmarks[0]!);
    a[27]!.visibility = .2;
    expect(previewStatus(a,false)).toMatchObject({hint:"Show your ankle",label:"Body found · 4/5 joints"});
    const b = structuredClone(front.landmarks[0]!);
    b[16]!.visibility = .49;
    expect(previewStatus(b,true)).toMatchObject({hint:"Show both wrists",label:"Body found · 5/6 joints"});
    expect(previewStatus(front.landmarks[0]!,true).hint).toBe("");
  });

  it("warns about edge clipping separately from visibility and scoring", () => {
    for (const [pose, isFront] of [[side, false], [front, true]] as const) {
      const points = structuredClone(pose.landmarks[0]!);
      expect(previewStatus(points, isFront).nearEdge).toBe(false);
      points[15]!.x = .985;
      expect(previewStatus(points, isFront)).toMatchObject({nearEdge:true, hint:""});
      expect(points[15]!.visibility).toBe(1);
      points[15]!.x = 1.05;
      expect(previewStatus(points, isFront).nearEdge).toBe(false);
      expect(previewStatus(points, isFront).hint).toContain("wrist");
    }
  });

  it("uses a visible second arm at an oblique solo lockout, never for depth or competition", () => {
    const oblique = decodePose([
      [11,.4,.4,1],[13,.5,.5,1],[15,.5,.6,1],[23,.65,.4,1],[27,.85,.4,1],
      [12,.3,.4,1],[14,.3,.5,.9],[16,.3,.6,1],
    ], "oblique");
    const align = (mode: "solo"|"competition") => {
      const session = new PushupSession({mode});
      for (let t=0;t<=1500;t+=100) session.processFrame(t,500,500,()=>oblique);
      return session;
    };
    const solo = align("solo");
    expect(solo.processFrame(1600,500,500,()=>oblique).appState).toBe("TRACKING");
    expect(align("competition").processFrame(1600,500,500,()=>oblique).appState).toBe("ALIGN");
    const low = structuredClone(oblique);
    low.landmarks[0]![11]!.y = .5;
    for (let t=1700;t<3000;t+=100) solo.processFrame(t,500,500,()=>low);
    expect(solo.processFrame(3000,500,500,()=>low).elbowAngle).toBeCloseTo(90,0);
    oblique.landmarks[0]![16]!.visibility = .2;
    expect(align("solo").processFrame(1600,500,500,()=>oblique).appState).toBe("ALIGN");
  });
});
