/**
 * counter.ts
 * ----------
 * Rep-counting state machine with form validation.
 *
 * Port of the Python prototype's `PushupCounter` class.
 * See /docs/rep-validity-rules.md for the full spec.
 */

import type { InvalidReason, RepFeedback, RepStage, RepState } from "./types.js";
import { rules } from "./rules.js";

const corrections: Record<InvalidReason, RepFeedback> = {
  back_form: "Keep your back and hips straight",
  shallow: "Go lower",
};

export interface CounterOptions {
  downThresh: number;
  upThresh: number;
  backStraightMin: number;
}

export class PushupCounter {
  readonly downThresh: number;
  readonly upThresh: number;
  readonly backStraightMin: number;

  private _count: number;
  private _stage: RepStage = "up";
  private minElbowInRep = 180;
  private backBrokeForm = false;
  private _feedback: RepFeedback = "Go!";

  constructor(options: CounterOptions, initialCount = 0) {
    this.downThresh = options.downThresh;
    this.upThresh = options.upThresh;
    this.backStraightMin = options.backStraightMin;
    this._count = initialCount;
  }

  get count(): number {
    return this._count;
  }

  get stage(): RepStage {
    return this._stage;
  }

  get feedback(): RepFeedback {
    return this._feedback;
  }

  get needsTop(): boolean {
    return this.waitingFor !== null;
  }

  get state(): RepState {
    return { count: this._count, stage: this._stage, feedback: this._feedback };
  }

  private waitingFor: "start" | "recovery" | null = null;
  private attempting = false;
  completed: { valid: boolean; bottom: number; invalidReasons: readonly InvalidReason[] } | null = null;

  /** Retain personalized thresholds, but require a new top before any descent. */
  startRound(): void {
    this._count = 0;
    this.waitingFor = "start";
    this.interrupt();
  }

  interrupt(): void {
    this.waitingFor ??= "recovery";
    this.attempting = false;
    this._stage = "up";
    this.minElbowInRep = 180;
    this.backBrokeForm = false;
    this.completed = null;
    this._feedback = this.waitingFor === "start" ? "Return to the starting position" : "Return to straight arms";
  }

  update(elbowAngle: number, backAngle: number): RepState {
    this.completed = null;
    if (this.waitingFor) {
      if (elbowAngle > this.upThresh && backAngle >= this.backStraightMin) {
        this._feedback = this.waitingFor === "start" ? "Go!" : "Tracking restored";
        this.waitingFor = null;
      }
      return this.state;
    }

    // Ignore small fluctuations at lockout. A partial dip can still be an attempt.
    if (!this.attempting) {
      if (elbowAngle >= this.upThresh - rules.attempt.startBelowUpByDeg) return this.state;
      this.attempting = true;
      this._feedback = "Go!";
    }
    this.minElbowInRep = Math.min(this.minElbowInRep, elbowAngle);
    if (backAngle < this.backStraightMin) this.backBrokeForm = true;
    if (elbowAngle < this.downThresh) this._stage = "down";

    if (elbowAngle > this.upThresh) {
      // Evaluate the latched failures once, in the order specified by the approved rules.
      const invalidReasons = rules.attempt.invalidReasonPriority.filter(
        (reason): reason is InvalidReason =>
          (reason === "back_form" && this.backBrokeForm) ||
          (reason === "shallow" && this._stage !== "down"),
      );
      const first = invalidReasons[0];
      const valid = first === undefined;
      this.completed = { valid, bottom: this.minElbowInRep, invalidReasons };
      if (valid) this._count += rules.attempt.pointsPerValidRep;
      this._feedback = valid ? "Good rep!" : corrections[first];
      this._stage = "up";
      this.attempting = false;
      this.minElbowInRep = 180;
      this.backBrokeForm = false;
    }
    return this.state;
  }
}
