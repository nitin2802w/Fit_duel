/**
 * poseAnalyzer.ts
 * ---------------
 * Extracts landmark points from a MediaPipe PoseLandmarkerResult and
 * selects the best body side. Bridges MediaPipe's JS API to the rest of
 * the engine.
 */

import type { PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import { calculateAngle } from "./geometry.js";
import { rules } from "./rules.js";
import type { BodySide, Point2D, SideResult } from "./types.js";

// MediaPipe landmark indices for the v1 side view.
const joints = {
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, ankle: 27 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, ankle: 28 },
};
const { requiredJoints, missingValue, tieSide } = rules.visibility;
const indices = (side: BodySide) =>
  requiredJoints.map(name => joints[side][name as keyof typeof joints.left]);
const leftIndices = indices("left");
const rightIndices = indices("right");

// In an oblique side view the near elbow can look bent even at lockout.
// Only blend a second well-observed, extended arm near the top. Never infer
// the bottom of an attempt or replace a missing shoulder, wrist or ankle.
export function soloElbowAngle(
  pose: SideResult, main: number, input: Pick<PoseLandmarkerResult, "landmarks">, width: number, height: number,
) {
  if (main < 130 || main >= 175) return main;
  const other = pose.side === "left" ? joints.right : joints.left;
  const points = input.landmarks[0]!;
  const arm = [other.shoulder, other.elbow, other.wrist].map(i => points[i]);
  if (!arm.every(p => p && Number.isFinite(p.visibility) && p.visibility >= rules.visibility.minInclusive &&
      p.visibility <= 1 && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)) return main;
  const [s,e,w] = arm.map((p): Point2D => [p!.x * width, p!.y * height]);
  const reach = pose.wrist[1] - pose.shoulder[1];
  if (reach <= 0 || w![1] - s![1] < reach * .55) return main;
  const alternate = calculateAngle(s!,e!,w!);
  return alternate >= 155 && alternate > main ? main * .4 + alternate * .6 : main;
}

export function validFrameDimensions(width: number, height: number): boolean {
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
}

/** Select the more visible side and measure its joints in frame pixels. */
export function analyzePose(
  result: Pick<PoseLandmarkerResult, "landmarks">,
  width: number,
  height: number,
): SideResult | null {
  const lms = result.landmarks?.[0];
  if (!lms || !validFrameDimensions(width, height)) return null;

  const score = (ids: number[]): number => {
    let minimum = 1;
    for (const i of ids) {
      const point = lms[i];
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
          !Number.isFinite(point.visibility) || point.visibility < 0 || point.visibility > 1) {
        return missingValue;
      }
      minimum = Math.min(minimum, point.visibility);
    }
    return minimum;
  };

  const left = score(leftIndices);
  const right = score(rightIndices);
  const confidence = Math.max(left, right);
  if (confidence === missingValue) return null;

  const side = left > right || (left === right && tieSide === "left") ? "left" : "right";
  const selected = joints[side];
  const pixels = (idx: number): Point2D => {
    const point = lms[idx]!;
    return [point.x * width, point.y * height];
  };
  return {
    side,
    confidence,
    shoulder: pixels(selected.shoulder),
    elbow: pixels(selected.elbow),
    wrist: pixels(selected.wrist),
    hip: pixels(selected.hip),
    ankle: pixels(selected.ankle),
  };
}
