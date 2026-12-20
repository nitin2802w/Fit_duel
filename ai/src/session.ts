/** Shared, camera-independent scoring for browser frames and landmark replay. */
import type { PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import { analyzePose, soloElbowAngle, validFrameDimensions } from "./poseAnalyzer.js";
import { measurementSettings, roundDurationMs, rules, type MeasurementOptions } from "./rules.js";
import { calculateAngle, isPlankOrientation } from "./geometry.js";
import { Smoother } from "./smoother.js";
import { Calibrator } from "./calibrator.js";
import { PushupCounter } from "./counter.js";
import { FrontTracker } from "./front.js";
import { emptySummary, recordAttempt } from "./formSummary.js";

import type { FrameResult, FormSummary, RepEvent, RepState, RoundStart, RoundStatus } from "./types.js";

export type SessionOptions = MeasurementOptions & {
  /** Called on every processed frame. */
  onFrame?: (result: FrameResult) => void;

  /** Called every time a rep attempt completes (valid or not). */
  onRepEvent?: (event: RepEvent) => void;
};

export class PushupSession {
  private readonly onFrame: SessionOptions["onFrame"];
  private readonly onRepEvent: SessionOptions["onRepEvent"];
  private readonly front: FrontTracker | null;

  private elbowSmoother: Smoother;
  private backSmoother: Smoother;
  private calibrator: Calibrator;
  private counter: PushupCounter | null = null;

  private appState: "ALIGN" | "TRACKING" = "ALIGN";
  private lostSince: number | null = null;
  private sessionStartMs: number | null = null;
  private lastFrame: { capturedAtMs: number; result: FrameResult } | null = null;
  private readonly round: Pick<RoundStatus, "phase" | "elapsedMs"> | null;
  private goAtMs: number | null = null;
  private calibratedAtMs: number | null = null;
  private summary = emptySummary;

  /** Current solo session or competition round, including completed attempts only. */
  get formSummary(): FormSummary {
    return this.summary;
  }

  constructor(options: SessionOptions) {
    const settings = measurementSettings(options);
    this.front = settings.cameraView === "front" ? new FrontTracker(settings.seconds * 1000, settings.alpha) : null;
    this.onFrame = options.onFrame;
    this.onRepEvent = options.onRepEvent;
    this.round = options.mode === "competition"
      ? { phase: "waiting", elapsedMs: 0 }
      : null;
    this.elbowSmoother = new Smoother(settings.alpha);
    this.backSmoother = new Smoother(settings.alpha);
    this.calibrator = new Calibrator(settings.seconds, !this.round);
  }

  /** Read landmarks lazily so invalid dimensions and stale frames skip detection. */
  processFrame(
    nowMs: number,
    width: number,
    height: number,
    detect: () => Pick<PoseLandmarkerResult, "landmarks">,
  ): FrameResult {
    if (!Number.isFinite(nowMs)) throw new RangeError("Frame time must be finite.");
    if (this.lastFrame && nowMs <= this.lastFrame.capturedAtMs) {
      // A late or duplicate capture must never rewind the detector or the round.
      return this.lastFrame.result;
    }
    this.sessionStartMs ??= nowMs;
    const sessionTs = nowMs - this.sessionStartMs;
    const gap = nowMs - (this.lastFrame?.capturedAtMs ?? nowMs);
    this.advanceRound(nowMs);
    const round = this.round;

    // Resolve both clocks before the returning sample can change a filter or finish a rep.
    const loss = this.lostSince === null ? 0 : nowMs - this.lostSince;
    const { tracking } = rules;
    if (gap > tracking.recalibrateGapMsExclusive || loss > tracking.recalibrateVisibilityLossMsExclusive) {
      this._enterAlign();
    } else if (gap > tracking.interruptGapMsExclusive) {
      this.front?.interrupt();
      this.resetFilters();
      if (this.appState === "ALIGN") this.calibrator.reset();
      else this.counter?.interrupt();
    } else if (loss > tracking.visibilityLoss.graceMsInclusive) {
      this.front?.interrupt();
      this.counter?.interrupt();
    }

    const input = validFrameDimensions(width, height) ? detect() : null;
    if (this.front) {
      const reading = this.front.update(input?.landmarks?.[0], width, height, nowMs);
      this.appState = this.front.calibrated ? "TRACKING" : "ALIGN";
      if (reading.detected) this.lostSince = null;
      else if (this.front.calibrated) this.lostSince ??= nowMs;
      const attempt = this.front.completed;
      if (attempt) this.record({
        repCompleted: true, valid: attempt.valid, invalidReasons: attempt.valid ? [] : ["shallow"],
        confidence: reading.confidence, elbowAngle: attempt.bottom, backAngle: null, timestamp: sessionTs,
      });
      return this.publish(nowMs, {
        timestamp: sessionTs, detected: reading.detected, confidence: reading.confidence,
        isPlank: reading.isPlank, elbowAngle: reading.angle, backAngle: null,
        appState: this.appState, calibrationProgress: reading.progress,
        rep: { count: this.summary.valid, stage: this.front.down ? "down" : "up", feedback: reading.feedback },
      });
    }

    const pose = input ? analyzePose(input, width, height) : null;
    const confidence = pose?.confidence ?? rules.visibility.missingValue;
    const detected = pose !== null && confidence >= rules.visibility.minInclusive;

    let elbowAngle: number | null = null;
    let backAngle: number | null = null;
    let isPlank = false;

    if (detected && pose) {
      this.lostSince = null;
      const rawElbow = calculateAngle(pose.shoulder, pose.elbow, pose.wrist);
      const rawBack = calculateAngle(pose.shoulder, pose.hip, pose.ankle);
      const elbow = round ? rawElbow : soloElbowAngle(pose, rawElbow, input!, width, height);
      elbowAngle = this.elbowSmoother.update(elbow);
      backAngle = this.backSmoother.update(rawBack);
      isPlank = isPlankOrientation(pose.shoulder, pose.hip, pose.ankle).isPlank;
      if (!isPlank) {
        this.resetFilters();
        this.counter?.interrupt();
      }
    } else {
      // Clear angle history immediately, but retain observed depth and form during grace.
      this.resetFilters();
      if (this.appState === "ALIGN") this.calibrator.reset();
      else this.lostSince ??= nowMs;
    }

    let calibrationProgress = 0;
    const aligning = this.appState === "ALIGN";
    if (aligning && round?.phase !== "ended" && elbowAngle !== null && backAngle !== null) {
      const status = this.calibrator.update(elbowAngle, backAngle, confidence, isPlank, nowMs);
      calibrationProgress = status.progress;
      if (status.calibrated) {
        this.counter = new PushupCounter(status.thresholds, this.counter?.count ?? 0);
        this.calibratedAtMs = nowMs;
        this.appState = "TRACKING";
        if (round?.phase === "awaitingTop") this.counter.startRound();
      }
    }

    const counter = this.counter;
    let repState: RepState = counter?.state ?? { count: 0, stage: "up", feedback: "Go!" };
    if (round?.phase === "ended") {
      repState.feedback = "Round complete";
    } else if (this.appState === "ALIGN") {
      if (counter) repState.feedback = "Realign to resume";
    } else if (round?.phase === "waiting" || round?.phase === "countdown") {
      repState.feedback = "Wait for GO";
    } else if (counter && (!aligning || round?.phase === "awaitingTop")) {
      if (isPlank && elbowAngle !== null && backAngle !== null) {
        repState = counter.update(elbowAngle, backAngle);
        if (round?.phase === "awaitingTop" && !counter.needsTop) round.phase = "live";
        const attempt = counter.completed;
        if (attempt) {
          this.record({
            repCompleted: true,
            valid: attempt.valid,
            invalidReasons: attempt.invalidReasons,
            confidence,
            elbowAngle: attempt.bottom,
            backAngle,
            timestamp: sessionTs,
            ...(round && { roundElapsedMs: round.elapsedMs }),
          });
        }
      } else if (round?.phase !== "awaitingTop") {
        repState.feedback = detected
          ? "Not in plank position - counting paused"
          : counter.needsTop ? "Return to straight arms" : "Lost tracking - hold position...";
      }
    }
    const { completed, valid, invalid } = this.summary;
    const frameResult: FrameResult = {
      timestamp: sessionTs,
      ...(round && { round: { ...round, completed, valid, invalid } }),
      detected,
      confidence,
      isPlank,
      elbowAngle,
      backAngle,
      appState: this.appState,
      calibrationProgress,
      rep: repState,
    };

    return this.publish(nowMs, frameResult);
  }

  private record(event: RepEvent) {
    this.summary = recordAttempt(this.summary, event.invalidReasons);
    this.onRepEvent?.(event);
  }

  private publish(nowMs: number, frameResult: FrameResult): FrameResult {
    this.lastFrame = { capturedAtMs: nowMs, result: frameResult };
    this.onFrame?.(frameResult);
    return frameResult;
  }

  // ---------------------------------------------------------------------------
  // Controls
  // ---------------------------------------------------------------------------

  /** Schedule GO after calibration. Redelivery of the same start is harmless. */
  startRound({ goAtMs }: RoundStart): void {
    if (!this.round) throw new Error("Round starts require competition mode.");
    if (!Number.isFinite(goAtMs) || goAtMs < 0) throw new RangeError("Invalid GO time.");
    if (this.goAtMs === goAtMs) return;
    if (this.round.phase !== "waiting") throw new Error("A round is already scheduled or active.");
    if (this.calibratedAtMs === null || goAtMs < this.calibratedAtMs) {
      throw new Error("Complete calibration before the scheduled GO.");
    }
    this.goAtMs = goAtMs;
    this.round.phase = "countdown";
  }

  /** Force a return to the ALIGN phase (e.g. user pressed 'R'). */
  realign(): void {
    if (this.round?.phase === "ended") {
      // A rematch needs fresh calibration. In-round realignment keeps all totals.
      this.counter = null;
      this.round.phase = "waiting";
      this.round.elapsedMs = 0;
      this.summary = emptySummary;
      this.goAtMs = null;
    }
    this._enterAlign();
  }

  private advanceRound(capturedAtMs: number): void {
    const round = this.round;
    if (!round || this.goAtMs === null || capturedAtMs < this.goAtMs || round.phase === "ended") return;
    if (round.phase === "countdown") {
      this.resetFilters();
      this.counter?.startRound();
      this.summary = emptySummary;
      round.phase = "awaitingTop";
    }
    round.elapsedMs = Math.min(capturedAtMs - this.goAtMs, roundDurationMs);
    if (round.elapsedMs >= roundDurationMs) {
      round.phase = "ended";
      this.counter?.interrupt();
    }
  }

  private _enterAlign(): void {
    this.front?.interrupt(true);
    this.appState = "ALIGN";
    this.calibratedAtMs = null;
    this.lostSince = null;
    this.counter?.interrupt();
    this.calibrator.reset();
    this.resetFilters();
  }

  private resetFilters(): void {
    this.elbowSmoother.reset();
    this.backSmoother.reset();
  }
}
