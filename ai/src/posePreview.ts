import type { NormalizedLandmark } from "@mediapipe/tasks-vision";
import { rules } from "./rules";

const side = [11, 13, 15, 23, 27];
const other = side.map(i => i + 1);
const arms = [11, 13, 15, 12, 14, 16];
const names: Record<number, string> = {
  11: "shoulder", 12: "shoulder", 13: "elbow", 14: "elbow", 15: "wrist", 16: "wrist",
  23: "hip", 24: "hip", 27: "ankle", 28: "ankle",
};

function visible(p?: NormalizedLandmark) {
  return p && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 &&
    p.visibility >= rules.visibility.minInclusive && p.visibility <= 1;
}

// Name a missing joint on the best visible side, even if neither side is complete.
export function previewStatus(points: readonly NormalizedLandmark[], front: boolean) {
  const rank = (ids: number[]) => {
    const scores = ids.map(i => visible(points[i]) ? points[i]!.visibility : 0);
    return scores.filter(Boolean).length * 2 + Math.min(...scores);
  };
  const ids = front ? arms : rank(side) >= rank(other) ? side : other;
  const missing = ids.filter(i => !visible(points[i]));
  const seen = ids.length - missing.length;
  const name = names[missing[0] ?? -1];
  return {
    ids,
    label: points.length ? `Body found · ${seen}/${ids.length} joints` : "Looking for you",
    hint: points.length && name && missing.length
      ? front ? `Show both ${name}s` : `Show your ${name}`
      : "",
  };
}

/** Draw on a transparent layer in the same pixel space and mirror mode as the video. */
export function drawPose(canvas: HTMLCanvasElement, points: readonly NormalizedLandmark[],
  width: number, height: number, front: boolean) {
  const status = previewStatus(points, front);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return status;
  ctx.clearRect(0, 0, width, height);
  const scale = Math.max(1, Math.min(width, height) / 480);
  ctx.lineWidth = 3 * scale;
  ctx.strokeStyle = "#bffa78";
  ctx.lineCap = "round";
  for (const [a,b] of front ? [[11,13],[13,15],[11,12],[12,14],[14,16]] as const
                            : [[11,13],[13,15],[11,23],[23,27]] as const) {
    const offset = !front && status.ids === other ? 1 : 0;
    const from = points[a + offset], to = points[b + offset];
    if (!from || !to || !visible(from) || !visible(to)) continue;
    ctx.beginPath();
    ctx.moveTo(from.x * width, from.y * height);
    ctx.lineTo(to.x * width, to.y * height);
    ctx.stroke();
  }
  ctx.lineWidth = 2 * scale;
  ctx.strokeStyle = "#172219";
  for (const i of status.ids) {
    const p = points[i];
    if (!p || p.visibility < .15 || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    ctx.beginPath();
    ctx.arc(p.x * width, p.y * height, 5 * scale, 0, 2 * Math.PI);
    ctx.fillStyle = visible(p) ? "#c3fa80" : "#ffb651";
    ctx.fill();
    ctx.stroke();
  }
  return status;
}
