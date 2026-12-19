/**
 * engine.ts
 * ---------
 * FitDuelEngine — the main entry point for the AI Engine module.
 *
 * Orchestrates:
 *   - MediaPipe PoseLandmarker initialisation
 *   - Per-frame pose analysis
 *   - Calibration phase
 *   - Rep counting + form checking
 *   - Loss-of-tracking / re-alignment handling
 *   - Emitting FrameResult and RepEvent callbacks
 *
 * Usage:
 *   const engine = await FitDuelEngine.create({ onFrame, onRepEvent });
 *   engine.processVideoFrame(videoElement, timestampMs);
 *   engine.destroy();
 */

import { PoseLandmarker, FilesetResolver } from "@mediapipe/tasks-vision";

import { analyzePose, validFrameDimensions } from "./poseAnalyzer.js";
import { measurementSettings, roundDurationMs, rules, type MeasurementOptions } from "./rules.js";
import { calculateAngle, isPlankOrientation } from "./geometry.js";
import { Smoother } from "./smoother.js";
import { Calibrator } from "./calibrator.js";
import { PushupCounter } from "./counter.js";
import { emptySummary, recordAttempt } from "./formSummary.js";
import { loadVisionAssets } from "./visionAssets.js";

import type {
  FrameResult,
  FormSummary,
  RepEvent,
  RepState,
  RoundStart,
  RoundStatus,
} from "./types.js";

// ---------------------------------------------------------------------------
// Engine options
// ---------------------------------------------------------------------------

/** Defaults to solo. Competition always uses the approved measurement settings. */
export type FitDuelEngineOptions = MeasurementOptions & {
  /**
   * URL or path to the MediaPipe Pose Landmarker WASM bundle.
   * Defaults to local assets.
   */
  wasmLoaderUrl?: string;

  /**
   * URL or path to the pose_landmarker_lite.task model file.
   * Defaults to local assets.
   */
  modelAssetPath?: string;

  /** Called on every processed frame. */
  onFrame?: (result: FrameResult) => void;

  /** Called every time a rep attempt completes (valid or not). */
  onRepEvent?: (event: RepEvent) => void;
};

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class FitDuelEngine {
  private landmarker: PoseLandmarker;
  private onFrame: FitDuelEngineOptions["onFrame"];
  private onRepEvent: FitDuelEngineOptions["onRepEvent"];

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

  // Prevent direct construction — use FitDuelEngine.create()
  private constructor(
    landmarker: PoseLandmarker,
    options: FitDuelEngineOptions,
    settings: ReturnType<typeof measurementSettings>,
  ) {
    this.landmarker = landmarker;
    this.onFrame = options.onFrame;
    this.onRepEvent = options.onRepEvent;
    this.round = options.mode === "competition"
      ? { phase: "waiting", elapsedMs: 0 }
      : null;
    this.elbowSmoother = new Smoother(settings.alpha);
    this.backSmoother = new Smoother(settings.alpha);
    this.calibrator = new Calibrator(settings.seconds);
  }

  // ---------------------------------------------------------------------------
  // Factory
  // ---------------------------------------------------------------------------

  static async create(options: FitDuelEngineOptions = {}): Promise<FitDuelEngine> {
    const settings = measurementSettings(options);
    const wasmLoaderUrl =
      options.wasmLoaderUrl ??
      "/vision/wasm";

    const modelAssetPath =
      options.modelAssetPath ??
      "/vision/pose_landmarker_lite.task";

    const vision = await FilesetResolver.forVisionTasks(wasmLoaderUrl);

    const assets = await loadVisionAssets(vision, modelAssetPath);
    try {
      const landmarker = await PoseLandmarker.createFromOptions(assets.fileset, {
        baseOptions: { modelAssetBuffer: assets.modelAssetBuffer, delegate: "CPU" },
        runningMode: "VIDEO",
        numPoses: rules.maxPoses,
        minPoseDetectionConfidence: rules.minPoseDetectionConfidence,
        minTrackingConfidence: rules.minTrackingConfidence,
      });
      return new FitDuelEngine(landmarker, options, settings);
    } finally {
      assets.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Per-frame processing
  // ---------------------------------------------------------------------------

  /**
   * Process one video frame. Call this in your requestAnimationFrame loop.
   *
   * @param video      The HTMLVideoElement capturing the webcam.
   * @param timestampMs Monotonic capture time in ms. Competition callers must
   *                    use the GO clock, even if processing finishes later.
   */
  processVideoFrame(video: HTMLVideoElement, timestampMs: number): FrameResult {
    if (!Number.isFinite(timestampMs)) throw new RangeError("Frame time must be finite.");
    if (this.lastFrame && timestampMs <= this.lastFrame.capturedAtMs) {
      // A late or duplicate capture must never rewind the detector or the round.
      return this.lastFrame.result;
    }
    const width = video.videoWidth;
    const height = video.videoHeight;
    const nowMs = timestampMs;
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
      this.resetFilters();
      if (this.appState === "ALIGN") this.calibrator.reset();
      else this.counter?.interrupt();
    } else if (loss > tracking.visibilityLoss.graceMsInclusive) {
      this.counter?.interrupt();
    }

    const pose = validFrameDimensions(width, height)
      ? analyzePose(this.landmarker.detectForVideo(video, nowMs), width, height)
      : null;
    const confidence = pose?.confidence ?? rules.visibility.missingValue;
    const detected = pose !== null && confidence >= rules.visibility.minInclusive;

    let elbowAngle: number | null = null;
    let backAngle: number | null = null;
    let isPlank = false;

    if (detected && pose) {
      this.lostSince = null;
      const rawElbow = calculateAngle(pose.shoulder, pose.elbow, pose.wrist);
      const rawBack = calculateAngle(pose.shoulder, pose.hip, pose.ankle);
      elbowAngle = this.elbowSmoother.update(rawElbow);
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
          this.summary = recordAttempt(this.summary, attempt.invalidReasons);
          this.onRepEvent?.({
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

  /** Release all MediaPipe resources. */
  destroy(): void {
    this.landmarker.close();
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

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
