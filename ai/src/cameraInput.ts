import type { PoseLandmarker, PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import { rules } from "./rules.js";

type Reading = Pick<PoseLandmarkerResult, "landmarks">;
type Detector = Pick<PoseLandmarker, "detectForVideo">;

// Only retry after sustained loss. One detector call per frame keeps the VIDEO
// timestamps monotonic and avoids competing with inference on slower devices.
const retryMs = 400;
const passes = [
  { zoom: 1, enhance: false },
  { zoom: 1, enhance: true },
  { zoom: 2, enhance: false },
  { zoom: 2, enhance: true },
];

function canvas() {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas unavailable");
  return ctx;
}

// Estimate the light range once per recovery pass from a small local sample.
// Trim only the brightest and darkest 1% so a small subject is still sampled.
function exposure(ctx: CanvasRenderingContext2D, video: HTMLVideoElement): string {
  ctx.canvas.width = 32;
  ctx.canvas.height = 24;
  // Favor the athlete over bright windows or dark margins around the scene.
  const { videoWidth: w, videoHeight: h } = video;
  ctx.drawImage(video, w/4, h/4, w/2, h/2, 0, 0, 32, 24);
  const { data } = ctx.getImageData(0, 0, 32, 24);
  const light = [];
  for (let i = 0; i < data.length; i += 4) {
    light.push(.21 * data[i]! + .72 * data[i+1]! + .07 * data[i+2]!);
  }
  light.sort((a,b) => a-b);
  const trim = Math.floor(light.length * .01);
  const low = light[trim]!, high = light[light.length - 1 - trim]!;
  if (high - low >= 75) return "none";
  const brightness = Math.min(3, Math.max(.65, 255 / Math.max(1, high + low)));
  const contrast = Math.min(3, Math.max(1, 180 / Math.max(1, (high - low) * brightness)));
  return `brightness(${brightness}) contrast(${contrast})`;
}

export class SoloCameraInput {
  private pass = 0;
  private missingAt: number | null = null;
  private ctx: CanvasRenderingContext2D | undefined;
  private filter: string | undefined;
  private checkLightAt = 0;
  private checkDistance = true;

  constructor(private readonly front: boolean) {}

  read(detector: Detector, video: HTMLVideoElement, time: number): Reading {
    // A dim image can still produce a full but inaccurate skeleton. Check
    // contrast on startup and periodically as the webcam adjusts its exposure.
    if (typeof document !== "undefined" && time >= this.checkLightAt) {
      this.checkLightAt = time + 2000;
      this.filter = exposure(this.ctx ??= canvas(), video);
      this.pass = (this.pass >= 2 ? 2 : 0) + Number(this.filter !== "none");
    }
    if (this.missingAt !== null && time - this.missingAt >= retryMs && typeof document !== "undefined") {
      this.pass = (this.pass + 1) % passes.length;
      this.filter = undefined;
      this.missingAt = null;
    }
    const { zoom, enhance } = passes[this.pass]!;
    let source: HTMLVideoElement | HTMLCanvasElement = video;
    if (this.pass !== 0) {
      const ctx = this.ctx ??= canvas();
      const { videoWidth: w, videoHeight: h } = video;
      this.filter ??= enhance ? exposure(ctx, video) : "none";
      if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
        ctx.canvas.width = w;
        ctx.canvas.height = h;
      }
      ctx.filter = this.filter;
      ctx.drawImage(video, (w-w/zoom)/2, (h-h/zoom)/2, w/zoom, h/zoom, 0, 0, w, h);
      source = ctx.canvas;
    }
    const result = detector.detectForVideo(source, time);
    const points = result.landmarks[0];
    if (!points?.length) {
      this.missingAt ??= time;
      this.checkDistance = true;
    } else {
      this.missingAt = null;
      // A tiny front pose may be found but fluctuate too much to hold still.
      // Only zoom on acquisition, and only if both arms fit inside the crop.
      if (this.checkDistance && this.front && zoom === 1 && typeof document !== "undefined" &&
          [11,12,13,14,15,16].every(i => {
            const p = points[i];
            return p && p.visibility >= .5 && Math.abs(p.x-.5) < .21 && Math.abs(p.y-.5) < .21;
          }) && Math.abs(points[11]!.x - points[12]!.x) * video.videoWidth <
            .12 * Math.min(video.videoWidth, video.videoHeight)) {
        this.pass += 2;
      }
      this.checkDistance = false;
    }
    if (!points?.length) return result;

    // Do not treat extrapolated points outside the crop as observations.
    // If the athlete moves closer, switch back to full framing on the next frame.
    const restored = points.map(p => {
      const inside = p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
      if (zoom === 1 && inside) return p;
      return { ...p, x: .5 + (p.x-.5)/zoom, y: .5 + (p.y-.5)/zoom,
        z: p.z/zoom, visibility: inside ? p.visibility : 0 };
    });
    if (zoom === 1) return { landmarks: [restored] };
    const joints = this.front ? [11,12,13,14,15,16] : [11,12,13,14,15,16,23,24,27,28];
    const seen = (i: number) => (restored[i]?.visibility ?? 0) >= rules.visibility.minInclusive;
    const complete = this.front ? joints.every(seen) :
      [0,1].some(offset => [11,13,15,23,27].every(i => seen(i + offset)));
    if (!complete || points.some((p,i) => joints.includes(i) &&
        p.visibility >= rules.visibility.minInclusive && (p.x < .025 || p.x > .975 || p.y < .025 || p.y > .975))) {
      this.reset();
    }
    return { landmarks: [restored] };
  }

  reset() {
    this.pass = 0;
    this.filter = undefined;
    this.missingAt = null;
    this.checkLightAt = 0;
    this.checkDistance = true;
    if (this.ctx) this.ctx.canvas.width = this.ctx.canvas.height = 0;
  }
}
