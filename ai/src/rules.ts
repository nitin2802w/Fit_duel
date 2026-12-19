import { browser, match } from "../../rulesets/pushup.v1.json";

// Asset preparation checks this policy against the approved v1 digest.
export const rules = browser;
export const roundDurationMs = match.durationMs;
export const holdSeconds = rules.calibration.continuousHoldMs / 1000;

export type MeasurementOptions =
  | { mode?: "solo"; smootherAlpha?: number; calibrationHoldSeconds?: number }
  | { mode: "competition"; smootherAlpha?: never; calibrationHoldSeconds?: never };

export function measurementSettings(options: MeasurementOptions) {
  const { mode = "solo", smootherAlpha, calibrationHoldSeconds } = options;
  // JavaScript callers can bypass the TypeScript restriction.
  if (mode !== "solo" && (smootherAlpha !== undefined || calibrationHoldSeconds !== undefined)) {
    throw new Error("Only solo mode allows smoothing or calibration overrides.");
  }
  const alpha = smootherAlpha ?? rules.geometry.angleEmaAlpha;
  const seconds = calibrationHoldSeconds ?? holdSeconds;
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
    throw new RangeError("smootherAlpha must be greater than 0 and at most 1.");
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new RangeError("calibrationHoldSeconds must be positive and finite.");
  }
  return { alpha, seconds };
}
