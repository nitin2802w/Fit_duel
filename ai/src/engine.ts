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

import {
  PoseLandmarker,
  FilesetResolver,
  type PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";

import { analyzePose } from "./poseAnalyzer.js";
import { calculateAngle, isPlankOrientation } from "./geometry.js";
import { Smoother } from "./smoother.js";
import { Calibrator } from "./calibrator.js";
import { PushupCounter } from "./counter.js";
import { loadVisionAssets } from "./visionAssets.js";

import type {
  FrameResult,
  RepEvent,
  RepState,
  RepFeedback,
} from "./types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Landmark confidence below which we don't trust the reading. */
const VISIBILITY_THRESHOLD = 0.5;

/** How long (ms) to tolerate tracking loss before returning to ALIGN. */
const LOST_LIMIT_MS = 1500;

// ---------------------------------------------------------------------------
// Engine options
// ---------------------------------------------------------------------------

export interface FitDuelEngineOptions {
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

  /** EMA alpha for angle smoothing. Default: 0.4. */
  smootherAlpha?: number;

  /** Seconds to hold the calibration pose. Default: 1.5. */
  calibrationHoldSeconds?: number;
}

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
  private previousMs: number | null = null;

  // Prevent direct construction — use FitDuelEngine.create()
  private constructor(
    landmarker: PoseLandmarker,
    options: FitDuelEngineOptions,
  ) {
    this.landmarker = landmarker;
    this.onFrame = options.onFrame;
    this.onRepEvent = options.onRepEvent;
    this.elbowSmoother = new Smoother(options.smootherAlpha ?? 0.4);
    this.backSmoother = new Smoother(options.smootherAlpha ?? 0.4);
    this.calibrator = new Calibrator(options.calibrationHoldSeconds ?? 1.5);
  }

  // ---------------------------------------------------------------------------
  // Factory
  // ---------------------------------------------------------------------------

  static async create(options: FitDuelEngineOptions = {}): Promise<FitDuelEngine> {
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
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      return new FitDuelEngine(landmarker, options);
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
   * @param timestampMs  Monotonically increasing timestamp in ms (e.g. from rAF).
   */
  processVideoFrame(video: HTMLVideoElement, timestampMs: number): FrameResult {
    const result: PoseLandmarkerResult = this.landmarker.detectForVideo(
      video,
      timestampMs,
    );

    const width = video.videoWidth;
    const height = video.videoHeight;
    const nowMs = timestampMs;
    this.sessionStartMs ??= nowMs;
    const sessionTs = nowMs - this.sessionStartMs;
    const gap = nowMs - (this.previousMs ?? nowMs);
    this.previousMs = nowMs;
    if (gap > LOST_LIMIT_MS || (this.lostSince !== null && nowMs - this.lostSince > LOST_LIMIT_MS)) {
      this._enterAlign();
    } else if (gap > 500) {
      if (this.appState === "ALIGN") this._enterAlign();
      else this.counter?.interrupt();
    }

    const pose = analyzePose(result, width, height);

    const confidence = pose?.confidence ?? 0;
    const detected = pose !== null && confidence >= VISIBILITY_THRESHOLD;
    const haveGoodReading = detected;

    let elbowAngle: number | null = null;
    let backAngle: number | null = null;
    let isPlank = false;

    if (haveGoodReading && pose) {
      const rawElbow = calculateAngle(pose.shoulder, pose.elbow, pose.wrist);
      const rawBack = calculateAngle(pose.shoulder, pose.hip, pose.ankle);
      elbowAngle = this.elbowSmoother.update(rawElbow);
      backAngle = this.backSmoother.update(rawBack);
      isPlank = isPlankOrientation(pose.shoulder, pose.hip, pose.ankle).isPlank;
    }

    if (!haveGoodReading || !isPlank) {
      this.elbowSmoother.reset();
      this.backSmoother.reset();
      if (this.appState === "ALIGN") this.calibrator.reset();
      else this.counter?.interrupt();
    }
    if (this.appState === "TRACKING") {
      this.lostSince = haveGoodReading ? null : this.lostSince ?? nowMs;
    }

    // --- State behaviour ---
    let calibrationProgress = 0;
    let repState: RepState = this.counter?.state ?? {
      count: 0,
      stage: "up",
      feedback: "Go!",
    };

    if (this.appState === "ALIGN") {
      if (haveGoodReading && elbowAngle !== null && backAngle !== null) {
        const status = this.calibrator.update(
          elbowAngle,
          backAngle,
          confidence,
          isPlank,
          nowMs,
        );
        calibrationProgress = status.progress;

        if (status.calibrated) {
          const prevCount = this.counter?.count ?? 0;
          this.counter = new PushupCounter(status.thresholds, prevCount);
          this.appState = "TRACKING";
          repState = this.counter.state;
        }
      }
    } else {
      // TRACKING
      if (haveGoodReading && isPlank && elbowAngle !== null && backAngle !== null && this.counter) {
        repState = this.counter.update(elbowAngle, backAngle);
        const attempt = this.counter.completed;
        if (attempt) {
          const repEvent: RepEvent = {
            repCompleted: true,
            valid: attempt.valid,
            confidence,
            elbowAngle: attempt.bottom,
            backAngle: backAngle,
            timestamp: sessionTs,
          };
          this.onRepEvent?.(repEvent);
        }
      } else if (this.counter) {
        // Paused — return current state with appropriate feedback
        const pauseFeedback: RepFeedback = !haveGoodReading
          ? "Lost tracking - hold position..."
          : "Not in plank position - counting paused";
        repState = {
          count: this.counter.count,
          stage: this.counter.stage,
          feedback: pauseFeedback,
        };
      }
    }

    const frameResult: FrameResult = {
      timestamp: sessionTs,
      detected,
      confidence,
      isPlank,
      elbowAngle,
      backAngle,
      appState: this.appState,
      calibrationProgress,
      rep: repState,
    };

    this.onFrame?.(frameResult);
    return frameResult;
  }

  // ---------------------------------------------------------------------------
  // Controls
  // ---------------------------------------------------------------------------

  /** Force a return to the ALIGN phase (e.g. user pressed 'R'). */
  realign(): void {
    this._enterAlign();
  }

  /** Release all MediaPipe resources. */
  destroy(): void {
    this.landmarker.close();
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private _enterAlign(): void {
    this.appState = "ALIGN";
    this.lostSince = null;
    this.calibrator.reset();
    this.elbowSmoother.reset();
    this.backSmoother.reset();
  }
}
