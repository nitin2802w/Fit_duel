/**
 * calibrator.ts
 * -------------
 * Waits for the user to hold a valid push-up starting position for
 * `holdSeconds`, then derives personalised angle thresholds for that
 * specific person/camera setup.
 *
 * Port of the Python prototype's `Calibrator` class.
 */

import { deriveThresholds } from "./geometry.js";
import { holdSeconds as defaultHoldSeconds, rules, soloAlignment } from "./rules.js";
import type { CalibrationStatus } from "./types.js";

export class Calibrator {
  private holdSeconds: number;
  private holdStart: number | null = null;
  private samples = 0;
  private elbowTotal = 0;
  private backTotal = 0;

  constructor(holdSeconds = defaultHoldSeconds, private readonly solo = false) {
    this.holdSeconds = holdSeconds;
  }

  reset(): void {
    this.holdStart = null;
    this.samples = this.elbowTotal = this.backTotal = 0;
  }

  /**
   * Call once per frame during the ALIGN phase.
   *
   * @param elbowAngle  Smoothed elbow angle (degrees).
   * @param backAngle   Smoothed back (shoulder-hip-ankle) angle (degrees).
   * @param confidence  Visibility score for the detected side (0–1).
   * @param isPlank     Whether the body is in horizontal plank orientation.
   * @param nowMs       Current timestamp in milliseconds (default: Date.now()).
   */
  update(
    elbowAngle: number,
    backAngle: number,
    confidence: number,
    isPlank: boolean,
    nowMs = Date.now(),
  ): CalibrationStatus {
    const limits = this.solo ? soloAlignment : rules.calibration;
    // Solo lockout measurements can jitter around the start threshold. Keep a
    // hold through small variations only while all joints and the plank remain
    // visible. Require a strong start and return and check the hold average.
    const holding = this.solo && this.holdStart !== null;
    const aligned =
      confidence >= rules.visibility.minInclusive &&
      elbowAngle >= limits.minElbowDegInclusive - (holding ? 12 : 0) &&
      backAngle >= limits.minBackDegInclusive - (holding ? 5 : 0) &&
      isPlank;

    if (!aligned) {
      this.reset();
      return { calibrated: false, progress: 0, thresholds: null };
    }

    if (this.holdStart === null) {
      this.holdStart = nowMs;
    }

    this.samples++;
    this.elbowTotal += elbowAngle;
    this.backTotal += backAngle;

    const heldForMs = nowMs - this.holdStart;
    const progress = Math.min(heldForMs / (this.holdSeconds * 1000), 1);

    if (heldForMs < this.holdSeconds * 1000) {
      return { calibrated: false, progress, thresholds: null };
    }

    const meanElbow = this.elbowTotal / this.samples;
    const meanBack = this.backTotal / this.samples;

    if (this.solo && (meanElbow < limits.minElbowDegInclusive - 3 || meanBack < limits.minBackDegInclusive - 2)) {
      this.reset();
      return { calibrated: false, progress: 0, thresholds: null };
    }
    if (this.solo && (elbowAngle < limits.minElbowDegInclusive || backAngle < limits.minBackDegInclusive)) {
      return { calibrated: false, progress: .99, thresholds: null };
    }

    const thresholds = deriveThresholds(meanElbow, meanBack);

    return {
      calibrated: true,
      progress: 1,
      thresholds: {
        downThresh: thresholds.downThresh,
        upThresh: thresholds.upThresh,
        backStraightMin: thresholds.backStraightMin,
      },
    };
  }
}
