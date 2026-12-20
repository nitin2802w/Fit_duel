import type { NormalizedLandmark } from "@mediapipe/tasks-vision";

export type Pose = { landmarks: NormalizedLandmark[][] };

// Sparse MediaPipe rows use [index, normalized x, normalized y, visibility].
// Missing joints have zero visibility. An empty pose means no detection.
export function decodePose(rows: unknown, name: string): Pose {
  if (!Array.isArray(rows)) throw new Error(`Invalid pose ${name}`);
  if (rows.length === 0) return { landmarks: [] };
  const points = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0 }));
  const seen = new Set<number>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4 || !row.every(Number.isFinite)) {
      throw new Error(`Expected four finite numbers per landmark in ${name}`);
    }
    const [index, x, y, visibility] = row;
    if (!Number.isInteger(index) || index < 0 || index >= points.length || seen.has(index) ||
        visibility < 0 || visibility > 1) throw new Error(`Invalid joint or visibility in ${name}`);
    seen.add(index);
    points[index] = { x, y, z: 0, visibility };
  }
  return { landmarks: [points] };
}
