/**
 * types.ts
 * --------
 * Shared type definitions for the FitDuel AI Engine.
 * This is the event contract between the AI Engine and the rest of the app.
 */

// ---------------------------------------------------------------------------
// 2-D point (pixel coordinates)
// ---------------------------------------------------------------------------
export type Point2D = [number, number];

// ---------------------------------------------------------------------------
// Pose side auto-detection result
// ---------------------------------------------------------------------------
export type BodySide = "left" | "right";

export interface SideResult {
  side: BodySide;
  /** Minimum visibility score for the chosen side's key landmarks (0–1). */
  confidence: number;
  shoulder: Point2D;
  elbow: Point2D;
  wrist: Point2D;
  hip: Point2D;
  ankle: Point2D;
}

// ---------------------------------------------------------------------------
// Plank orientation result
// ---------------------------------------------------------------------------
export interface PlankResult {
  isPlank: boolean;
  torsoTiltDeg: number;
  legTiltDeg: number;
}

// ---------------------------------------------------------------------------
// Calibration state
// ---------------------------------------------------------------------------
export interface CalibrationThresholds {
  downThresh: number;
  upThresh: number;
  backStraightMin: number;
}

export type CalibrationStatus =
  | { calibrated: false; progress: number; thresholds: null }
  | { calibrated: true; progress: 1; thresholds: CalibrationThresholds };

// ---------------------------------------------------------------------------
// Rep state machine
// ---------------------------------------------------------------------------
export type RepStage = "up" | "down";

export type InvalidReason = "back_form" | "shallow";

/** Local counts for completed attempts. The two reason counts can overlap. */
export interface FormSummary {
  readonly completed: number;
  readonly valid: number;
  readonly invalid: number;
  readonly shallow: number;
  readonly back_form: number;
  readonly both: number;
  /** Fraction of valid attempts, or null before the first completion. */
  readonly formAccuracy: number | null;
}

export type RepFeedback =
  | "Show both arms and hands"
  | "Face the camera in a high plank"
  | "Keep your hands in place"
  | "Straighten both arms"
  | "Hold steady"
  | "Wait for GO"
  | "Return to the starting position"
  | "Round complete"
  | "Return to straight arms"
  | "Tracking restored"
  | "Realign to resume"
  | "Go!"
  | "Good rep!"
  | "Go lower"
  | "Keep your back and hips straight"
  | "Lost tracking - hold position..."
  | "Not in plank position - counting paused";

export interface RepState {
  count: number;
  stage: RepStage;
  feedback: RepFeedback;
}

export interface RoundStart {
  /** Synchronized GO mapped to the same monotonic clock as frame capture. */
  goAtMs: number;
}

/** Local competition measurements. The match server owns the accepted score. */
export interface RoundStatus {
  phase: "waiting" | "countdown" | "awaitingTop" | "live" | "ended";
  elapsedMs: number;
  completed: number;
  valid: number;
  invalid: number;
}

// ---------------------------------------------------------------------------
// The structured event emitted to the application on each frame.
// Only small events like this are ever sent to the server — never video.
// ---------------------------------------------------------------------------
export interface FrameResult {
  /** Milliseconds since the session started. */
  timestamp: number;

  /** Competition only. Elapsed time advances even while waiting for a top. */
  round?: RoundStatus;

  /** Whether a pose was detected with sufficient confidence. */
  detected: boolean;

  /** Minimum visibility across the joints required by the selected view. */
  confidence: number;

  /** The selected view's positioning check passed. Front view checks the upper body only. */
  isPlank: boolean;

  /** Smoothed elbow angle in degrees (null if not detected). */
  elbowAngle: number | null;

  /** Smoothed back angle in degrees. Null when missing or training front-on. */
  backAngle: number | null;

  /** Current app phase. */
  appState: "ALIGN" | "TRACKING";

  /** Calibration progress 0→1 (only meaningful in ALIGN phase). */
  calibrationProgress: number;

  /** Rep count, stage, and last feedback message. */
  rep: RepState;
}

// ---------------------------------------------------------------------------
// Rep event — emitted once per completed rep attempt (valid or invalid).
// Local measurement for the competition adapter or the solo UI.
// ---------------------------------------------------------------------------
export interface RepEvent {
  repCompleted: boolean;
  valid: boolean;
  /** Local only, in correction priority order. Empty for a valid rep. */
  invalidReasons: readonly InvalidReason[];
  confidence: number;
  elbowAngle: number;
  /** Solo front view cannot measure back alignment. */
  backAngle: number | null;
  /** Milliseconds since the first processed frame, including calibration. */
  timestamp: number;
  /** Competition only. Unrounded return-frame capture time relative to GO. */
  roundElapsedMs?: number;
}
