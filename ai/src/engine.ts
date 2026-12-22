import { PoseLandmarker, FilesetResolver, type NormalizedLandmark } from "@mediapipe/tasks-vision";
import { SoloCameraInput } from "./cameraInput.js";
import { PushupSession, type SessionOptions } from "./session.js";
import { rules } from "./rules.js";
import { loadVisionAssets } from "./visionAssets.js";
import type { FrameResult, FormSummary, RoundStart } from "./types.js";

/** Defaults to solo. Competition always uses the approved measurement settings. */
export type FitDuelEngineOptions = SessionOptions & {
  wasmLoaderUrl?: string;
  modelAssetPath?: string;
  /** Ephemeral, on-device preview only. Never included in rep events or history. */
  onPreview?: (points: readonly NormalizedLandmark[], width: number, height: number,
    frame?: HTMLCanvasElement) => void;
};

/** Browser camera adapter. All scoring lives in the shared push-up session. */
export class FitDuelEngine {
  private constructor(
    private readonly landmarker: PoseLandmarker,
    private readonly session: PushupSession,
    private readonly camera: SoloCameraInput | null,
    private readonly onPreview: FitDuelEngineOptions["onPreview"],
  ) {}

  static async create(options: FitDuelEngineOptions = {}): Promise<FitDuelEngine> {
    const session = new PushupSession(options);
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
      return new FitDuelEngine(landmarker, session,
        options.mode === "competition" ? null : new SoloCameraInput(options.cameraView === "front"), options.onPreview);
    } finally {
      assets.release();
    }
  }

  /** Timestamp is capture time in ms, on the same monotonic clock as GO. */
  processVideoFrame(video: HTMLVideoElement, timestampMs: number): FrameResult {
    const { videoWidth, videoHeight } = video;
    return this.session.processFrame(timestampMs, videoWidth, videoHeight, () => {
      const previous = this.camera?.previewFrame;
      if (previous?.width && (previous.width !== videoWidth || previous.height !== videoHeight)) {
        // The front calibration stores wrist positions in frame pixels. Never
        // compare across a camera resolution change or carry a partial rep.
        this.session.realign();
      }
      const reading = this.camera
        ? this.camera.read(this.landmarker, video, timestampMs)
        : this.landmarker.detectForVideo(video, timestampMs);
      this.onPreview?.(reading.landmarks[0] ?? [], videoWidth, videoHeight, this.camera?.previewFrame);
      return reading;
    });
  }

  get formSummary(): FormSummary {
    return this.session.formSummary;
  }

  startRound(start: RoundStart): void {
    this.session.startRound(start);
  }

  realign(): void {
    this.camera?.reset();
    this.session.realign();
  }

  destroy(): void {
    this.camera?.reset();
    this.landmarker.close();
  }
}
