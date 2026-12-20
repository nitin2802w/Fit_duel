/** Solo only. A head-on camera can see both arms but cannot grade the spine. */
import type { NormalizedLandmark } from "@mediapipe/tasks-vision";
import { calculateAngle } from "./geometry.js";
import { rules, soloAlignment } from "./rules.js";
import { Smoother } from "./smoother.js";
import type { Point2D, RepFeedback } from "./types.js";

type Arm = { wrist: Point2D; height: number; angle: number };
type Pose = { left: Arm; right: Arm; confidence: number; frontal: boolean; span: number };
type Top = { left: number; right: number; leftWrist: Point2D; rightWrist: Point2D };
type Attempt = { samples: number; bottom: number; deep: boolean; returns: number };

// Provisional solo thresholds. Distances are fractions of each arm's calibrated
// vertical reach. A larger drop needs less visible bend for tucked elbows.
const depth = { start: .18, full: .40, tucked: .53, returned: .16 };

function visible(p?: NormalizedLandmark): p is NormalizedLandmark {
  return !!p && p.visibility >= rules.visibility.minInclusive && p.visibility <= 1 &&
    Number.isFinite(p.visibility) && Number.isFinite(p.x) && Number.isFinite(p.y) &&
    p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
}

function readPose(points: NormalizedLandmark[] | undefined, width: number, height: number): Pose | null {
  if (!points) return null;
  const ids = [11, 12, 13, 14, 15, 16]; // Shoulders, elbows, wrists
  if (!ids.every(i => visible(points[i]))) return null;
  const pixel = (i: number): Point2D => [points[i]!.x * width, points[i]!.y * height];
  const shoulderL = pixel(11), shoulderR = pixel(12);
  const arm = (shoulder: Point2D, i: number): Arm => {
    const wrist = pixel(i + 2);
    return { wrist, height: wrist[1] - shoulder[1], angle: calculateAngle(shoulder, pixel(i), wrist) };
  };
  const left = arm(shoulderL, 13), right = arm(shoulderR, 14);
  const span = Math.abs(shoulderL[0] - shoulderR[0]);
  const spread = (left.wrist[0] - right.wrist[0]) * Math.sign(shoulderL[0] - shoulderR[0]);
  // Feet and hips often disappear behind the chest. Use visible lower-body
  // evidence to reject standing, without requiring it to start or finish.
  const shoulderY = (shoulderL[1] + shoulderR[1]) / 2;
  const upright = [23, 24].some(i => visible(points[i]) && pixel(i)[1] > shoulderY + .85 * span) ||
    [25, 26, 27, 28].some(i => visible(points[i]) && pixel(i)[1] > Math.max(left.wrist[1], right.wrist[1]) + .2 * span);
  // Recovery may find a distant athlete in the center crop. Coordinates
  // are already back in original pixels here, so allow a smaller span.
  const frontal = !upright && span >= Math.max(28, .06 * Math.min(width, height)) &&
    spread >= .45 * span && spread <= 2.8 * span &&
    Math.abs(shoulderL[1] - shoulderR[1]) <= .35 * span &&
    Math.abs(left.wrist[1] - right.wrist[1]) <= .35 * span &&
    Math.min(left.height, right.height) > -.1 * span;
  return { left, right, confidence: Math.min(...ids.map(i => points[i]!.visibility)), frontal, span };
}

function moved(pose: Pose, top: Top): boolean {
  const drift = (a: Point2D, b: Point2D) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return drift(pose.left.wrist, top.leftWrist) > .24 * top.left ||
    drift(pose.right.wrist, top.rightWrist) > .24 * top.right;
}

export class FrontTracker {
  private hold: { since: number; samples: number; top: Top } | null = null;
  private top: Top | null = null;
  private attempt: Attempt | null = null;
  private needsTop = false;
  private feedback: RepFeedback = "Go!";
  private readonly elbow: Smoother;
  completed: { valid: boolean; bottom: number } | null = null;

  constructor(private readonly holdMs: number, alpha: number) {
    this.elbow = new Smoother(alpha);
  }

  get calibrated() { return this.top !== null; }
  get down() { return this.attempt?.deep === true; }

  interrupt(recalibrate = false) {
    if (recalibrate) this.top = null;
    this.elbow.reset();
    this.hold = this.attempt = this.completed = null;
    this.needsTop = this.calibrated;
    this.feedback = this.needsTop ? "Return to straight arms" : "Go!";
  }

  update(points: NormalizedLandmark[] | undefined, width: number, height: number, now: number) {
    this.completed = null;
    const pose = readPose(points, width, height);
    const handsMoved = pose && this.top && moved(pose, this.top);
    const result = (feedback: RepFeedback, progress = 0, angle: number | null = null) => ({
      feedback, progress, angle, detected: !!pose, confidence: pose?.confidence ?? 0,
      isPlank: pose?.frontal === true && !handsMoved,
    });
    if (!pose) {
      this.hold = null;
      this.elbow.reset();
      return result("Show both arms and hands");
    }
    if (!pose.frontal) {
      this.interrupt();
      return result("Face the camera in a high plank");
    }
    const { left, right, span } = pose;
    const mean = (left.angle + right.angle) / 2;
    const extended = Math.min(left.angle, right.angle) >= 135 && mean >= soloAlignment.minElbowDegInclusive;
    const angle = this.elbow.update(mean);
    if (!this.top) {
      if (!extended || Math.min(left.height, right.height) < .60 * span ||
          Math.max(left.height, right.height) > 2.4 * span) {
        this.hold = null;
        return result("Straighten both arms", 0, angle);
      }
      if (!this.hold || moved(pose, this.hold.top) ||
          Math.abs(left.height / this.hold.top.left - 1) > .15 ||
          Math.abs(right.height / this.hold.top.right - 1) > .15) {
        this.hold = { since: now, samples: 0, top: {
          left: left.height, right: right.height, leftWrist: left.wrist, rightWrist: right.wrist,
        }};
      }
      const { top, since } = this.hold;
      const n = ++this.hold.samples;
      top.left += (left.height - top.left) / n;
      top.right += (right.height - top.right) / n;
      const progress = Math.min(1, (now - since) / this.holdMs);
      if (progress < 1) return result("Hold steady", progress, angle);
      this.top = top;
      this.hold = null;
      return result("Go!", 1, angle);
    }

    if (handsMoved) {
      this.interrupt();
      return result("Keep your hands in place");
    }
    const dropL = 1 - left.height / this.top.left;
    const dropR = 1 - right.height / this.top.right;
    const drop = (dropL + dropR) / 2;
    const returned = extended && Math.max(dropL, dropR) <= depth.returned;
    if (this.needsTop) {
      if (returned) {
        this.needsTop = false;
        this.feedback = "Tracking restored";
      }
    } else if (Math.min(dropL, dropR) >= .12 && drop >= depth.start && mean < 160) {
      // Require multiple observations of the descent so one bad frame cannot score.
      const attempt = this.attempt ??= { samples: 0, bottom: angle, deep: false, returns: 0 };
      attempt.samples++;
      attempt.returns = 0;
      attempt.bottom = Math.min(attempt.bottom, angle);
      const straighter = Math.max(left.angle, right.angle);
      if (Math.min(dropL, dropR) >= .30 &&
          ((drop >= depth.full && mean <= 140 && straighter <= 155) ||
           (drop >= depth.tucked && straighter <= 170))) attempt.deep = true;
      this.feedback = "Go!";
    } else if (this.attempt) {
      const a = this.attempt;
      a.returns = returned ? a.returns + 1 : 0;
      if (a.returns >= 2) {
        if (a.samples >= 2) {
          this.completed = { valid: a.deep, bottom: a.bottom };
          this.feedback = a.deep ? "Good rep!" : "Go lower";
        }
        this.attempt = null;
      }
    }
    return result(this.feedback, 0, angle);
  }
}
