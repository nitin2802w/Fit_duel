import type { PoseLandmarker, PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import { analyzePose } from "./poseAnalyzer.js";
import { rules } from "./rules.js";
import type { Point2D, SideResult } from "./types.js";

type Reading = Pick<PoseLandmarkerResult, "landmarks">;
type Detector = Pick<PoseLandmarker, "detectForVideo">;

// Only retry after sustained loss. One detector call per frame keeps the VIDEO
// timestamps monotonic and avoids competing with inference on slower devices.
const retryMs = 400;
const distance = (a: Point2D, b: Point2D) => Math.hypot(a[0]-b[0], a[1]-b[1]);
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
function exposure(ctx: CanvasRenderingContext2D, frame: HTMLCanvasElement): string {
  ctx.canvas.width = 32;
  ctx.canvas.height = 24;
  // Favor the athlete over bright windows or dark margins around the scene.
  const { width: w, height: h } = frame;
  ctx.drawImage(frame, w/4, h/4, w/2, h/2, 0, 0, 32, 24);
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
  private frame: CanvasRenderingContext2D | undefined;
  private sample: CanvasRenderingContext2D | undefined;
  private ctx: CanvasRenderingContext2D | undefined;
  private filter: string | undefined;
  private checkLightAt = 0;
  private checkDistance = true;
  private previous: { pose: SideResult; time: number } | undefined;
  private lastJump = -Infinity;
  private grayscale = false;

  constructor(private readonly front: boolean) {}

  /** Unfiltered full frame for this reading only. Reused on the next capture. */
  get previewFrame() { return this.frame?.canvas; }

  // A planted wrist can jump into the torso on a high-contrast background
  // despite a high visibility score. Only change detector input after repeated
  // jumps on the same arm with a steady torso. Never synthesize joint positions.
  private checkWrist(reading: Reading, width: number, height: number, time: number) {
    const pose = analyzePose(reading, width, height);
    const previous = this.previous;
    if (!pose || pose.confidence < rules.visibility.minInclusive) {
      this.previous = undefined;
      this.lastJump = -Infinity;
      return;
    }
    this.previous = { pose, time };
    if (!previous || previous.pose.side !== pose.side || time - previous.time > 200) {
      this.lastJump = -Infinity;
      return;
    }
    const span = Math.abs(pose.shoulder[0] - pose.ankle[0]);
    if (span < width * .2 || distance(pose.shoulder, previous.pose.shoulder) > .04 * span ||
        distance(pose.hip, previous.pose.hip) > .04 * span) {
      this.lastJump = -Infinity;
      return;
    }
    if (distance(pose.wrist, previous.pose.wrist) > .12 * span) {
      this.grayscale = time - this.lastJump <= 800;
      this.lastJump = time;
    }
  }

  read(detector: Detector, video: HTMLVideoElement, time: number): Reading {
    const { videoWidth: w, videoHeight: h } = video;
    // A webcam's backing texture can be larger than its reported video size.
    // Draw the entire visible image (no source rectangle) into a fixed-size
    // buffer once. The detector and preview must see the exact same pixels.
    if (typeof document !== "undefined") {
      const frame = this.frame ??= canvas();
      if (frame.canvas.width !== w || frame.canvas.height !== h) {
        frame.canvas.width = w;
        frame.canvas.height = h;
        this.fullFrame();
      }
      frame.drawImage(video, 0, 0, w, h);
    }
    const captured = this.previewFrame;
    // A dim image can still produce a full but inaccurate skeleton. Check
    // contrast on startup and periodically as the webcam adjusts its exposure.
    if (captured && time >= this.checkLightAt) {
      this.checkLightAt = time + 2000;
      this.filter = exposure(this.sample ??= canvas(), captured);
      this.pass = (this.pass >= 2 ? 2 : 0) + Number(this.filter !== "none");
    }
    if (this.missingAt !== null && time - this.missingAt >= retryMs && captured) {
      this.grayscale = false;
      this.pass = (this.pass + 1) % passes.length;
      this.filter = undefined;
      this.missingAt = null;
    }
    const { zoom, enhance } = passes[this.pass]!;
    let source: HTMLVideoElement | HTMLCanvasElement = captured ?? video;
    if (captured && (this.pass !== 0 || this.grayscale)) {
      const ctx = this.ctx ??= canvas();
      this.filter ??= enhance ? exposure(this.sample ??= canvas(), captured) : "none";
      if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
        ctx.canvas.width = w;
        ctx.canvas.height = h;
      }
      ctx.filter = this.grayscale
        ? this.filter === "none" ? "grayscale(1)" : `grayscale(1) ${this.filter}`
        : this.filter;
      ctx.drawImage(captured, (w-w/zoom)/2, (h-h/zoom)/2, w/zoom, h/zoom, 0, 0, w, h);
      source = ctx.canvas;
    }
    const result = detector.detectForVideo(source, time);
    const points = result.landmarks[0];
    if (!points?.length) {
      this.missingAt ??= time;
      this.checkDistance = true;
      this.previous = undefined;
    } else {
      this.missingAt = null;
      // A tiny front pose may be found but fluctuate too much to hold still.
      // Only zoom on acquisition, and only if both arms fit inside the crop.
      if (this.checkDistance && this.front && zoom === 1 && captured &&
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
    if (zoom === 1) {
      const reading = { landmarks: [restored] };
      if (!this.front && !this.grayscale && captured) this.checkWrist(reading, w, h, time);
      return reading;
    }
    const joints = this.front ? [11,12,13,14,15,16] : [11,12,13,14,15,16,23,24,27,28];
    const seen = (i: number) => (restored[i]?.visibility ?? 0) >= rules.visibility.minInclusive;
    const complete = this.front ? joints.every(seen) :
      [0,1].some(offset => [11,13,15,23,27].every(i => seen(i + offset)));
    if (!complete || points.some((p,i) => joints.includes(i) &&
        p.visibility >= rules.visibility.minInclusive && (p.x < .025 || p.x > .975 || p.y < .025 || p.y > .975))) {
      // The current preview still needs the original pixels after crop recovery.
      this.fullFrame();
    }
    return { landmarks: [restored] };
  }

  private fullFrame() {
    this.previous = undefined;
    this.lastJump = -Infinity;
    this.grayscale = false;
    this.pass = 0;
    this.filter = undefined;
    this.missingAt = null;
    this.checkLightAt = 0;
    this.checkDistance = true;
  }

  reset() {
    this.fullFrame();
    for (const ctx of [this.frame, this.sample, this.ctx]) {
      if (ctx) ctx.canvas.width = ctx.canvas.height = 0;
    }
  }
}
