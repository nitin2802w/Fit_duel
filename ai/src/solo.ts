import { cameraView, goal, save, chime, duration, enableAudio } from "./training";
import { FitDuelEngine, type FrameResult } from "./index";
import { holdSeconds, soloAlignment } from "./rules";
import { drawPose } from "./posePreview";

const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const video = get<HTMLVideoElement>("video");
const overlay = get<HTMLCanvasElement>("#pose-overlay");
const live = get("#live");
let missingJoint = "";
const progress = get<HTMLProgressElement>("progress");
const start = get("#start");
const finish = get("#finish");
const align = get("#align");
const cue = get("#cue");
const detail = get("#detail");
const summaryPanel = get("#form-summary");
const phase = get("#phase");
const label = get("#label");
const count = get("#count");
const time = get("#time");
get("#hold-seconds").textContent = String(holdSeconds);

let generation = 0;
let stream: MediaStream | undefined;
let engine: FitDuelEngine | undefined;
let frame = 0;
let started: number | undefined;
let previousVideoTime = -1;

function release() {
  generation++;
  document.body.classList.remove("running");
  get("#offline").hidden = get("#reset").hidden = false;
  get("#mirror").hidden = get("#score").hidden = true;
  cancelAnimationFrame(frame);
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  video.srcObject = null;
  overlay.hidden = true;
  overlay.width = overlay.height = 0;
  missingJoint = "";
  engine?.destroy();
  engine = undefined;
  video.hidden = get("#live").hidden = finish.hidden = align.hidden = progress.hidden = true;
  get("#intro").hidden = start.hidden = false;
}

function elapsed() {
  return started === undefined ? 0 : Math.floor((performance.now() - started) / 1000);
}
function showTime() {
  time.textContent = duration(goal.mode === "timed" ? Math.max(0, goal.timed - elapsed()) : elapsed());
}
function stop() {
  if (!start.hidden) return;
  const seconds = goal.mode === "timed" ? Math.min(elapsed(),goal.timed) : elapsed();
  const reps = Number(count.textContent);
  const summary = engine?.formSummary;
  if (started !== undefined) save(reps,seconds);
  release();
  get("#result").hidden = started === undefined;
  get("#result").textContent = duration(seconds);
  phase.textContent = "Finished";
  get("#title").textContent = started === undefined ? "Setup ended" : goal.mode === "reps" && reps >= goal.reps ? "Goal reached!" : "Session complete";
  const front = cameraView === "front";
  get("#instructions").textContent = front
    ? "Camera off. Front view estimates depth only. Choose Side view to check back alignment."
    : "Camera off. Start again whenever you are ready.";
  label.textContent = "SESSION SUMMARY";
  cue.textContent = count.textContent + (count.textContent === "1" ? " valid rep" : " valid reps");
  if (started !== undefined && summary) {
    detail.textContent = `${summary.completed} completed · ${summary.invalid} invalid`;
    get("#accuracy-label").textContent = front ? "Depth pass rate" : "Form accuracy";
    get("#back-label").hidden = get("#form-back").hidden = front;
    get("#both-label").hidden = get("#form-both").hidden = front;
    get("#form-accuracy").textContent = summary.formAccuracy === null
      ? "—" : (summary.formAccuracy * 100).toFixed(1) + "%";
    get("#form-shallow").textContent = String(summary.shallow);
    get("#form-back").textContent = String(summary.back_form);
    get("#form-both").textContent = String(summary.both);
    summaryPanel.hidden = false;
  } else {
    detail.textContent = "Calibration ended before training started.";
  }
  start.textContent = "Start again";
}

function fail(error: unknown) {
  release();
  phase.textContent = "Paused";
  get("#title").textContent = "Camera off";
  get("#instructions").textContent = "Retrying starts a new session.";
  get("#result").hidden = started === undefined;
  get("#result").textContent = count.textContent + " reps";
  label.textContent = "SETUP HELP";
  cue.textContent = "Could not continue";
  const name = error instanceof Error ? error.name : "";
  detail.textContent = name === "NotAllowedError" ? "Allow camera access in your browser and try again."
    : name === "NotFoundError" ? "Connect a camera and try again."
    : name === "NotReadableError" ? "Close other apps using the camera and retry."
    : "Check your camera and local model files, then retry.";
  start.textContent = "Retry";
  console.error(error);
}

function render(result: FrameResult) {
  const score = String(result.rep.count);
  if (count.textContent !== score) {
    count.textContent = score;
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      count.animate([{ transform: "scale(1.4)" }, { transform: "scale(1)" }], 240);
    }
  }
  const aligning = result.appState === "ALIGN";
  progress.hidden = !aligning;
  progress.value = result.calibrationProgress;
  align.hidden = aligning;
  phase.textContent = aligning ? "Calibrating" : "Tracking";
  label.textContent = !aligning ? "LIVE FEEDBACK"
    : started === undefined ? "ALIGNMENT" : "REALIGN TO RESUME";
  let message: string = result.rep.feedback;
  if (cameraView === "front") {
    if (!aligning) started ??= performance.now();
    if (message === "Go!" && result.rep.stage === "down") message = "Push back up";
    detail.textContent = message === "Show both arms and hands"
      ? "Move back until both shoulders, elbows and wrists are visible."
      : message === "Keep your hands in place"
      ? "Return to your starting spot or recalibrate."
      : aligning ? `Face the camera and hold a high plank for ${holdSeconds} seconds.`
      : message === "Return to straight arms" ? "Fully extend both arms to resume."
      : "Keep your hands planted. Lower and return to straight arms.";
  } else if (aligning) {
    message = !result.detected ? "Show your full body"
      : !result.isPlank ? "Get into a high plank"
      : result.calibrationProgress > 0 && result.calibrationProgress < .99 ? "Hold steady"
      : (result.elbowAngle ?? 0) < soloAlignment.minElbowDegInclusive ? "Straighten your arms"
      : (result.backAngle ?? 0) < soloAlignment.minBackDegInclusive ? "Line up shoulders, hips and feet"
      : "Hold steady";
    detail.textContent = `Stay side-on with your feet in view for ${holdSeconds} seconds.`;
  } else {
    started ??= performance.now();
    if (result.rep.stage === "down" && message === "Go!") message = "Push back up";
    detail.textContent = message === "Lost tracking - hold position..."
      ? "Keep your whole body in view."
      : !result.isPlank || message === "Return to straight arms"
      ? "Show a full plank with straight arms and level hips to resume."
      : message === "Go!" || message === "Tracking restored"
      ? "Lower your body, then fully extend your arms."
      : "";
  }
  if (!result.detected) {
    if (missingJoint) message = missingJoint;
    detail.textContent = missingJoint
      ? "Move back until the highlighted joints are all green."
      : "Center yourself in the frame and add light from in front of you.";
  } else if (aligning && !result.isPlank) {
    detail.textContent = cameraView === "front"
      ? "Center both hands and shoulders. Keep the camera low and level."
      : "Turn sideways so your shoulders, hips and ankles form a line across the screen.";
  }
  if (cue.textContent !== message) cue.textContent = message;
}

async function begin() {
  if (start.hidden) return;
  const id = ++generation;
  summaryPanel.hidden = true;
  previousVideoTime = -1;
  started = undefined;
  count.textContent = "0";
  enableAudio();
  document.body.classList.add("running");
  get("#setup").hidden = get("#tabs").hidden = get("#reset").hidden = get("#result").hidden = true;
  get("#session").hidden = false;
  showTime();
  start.hidden = true;
  finish.hidden = false;
  finish.textContent = "Cancel";
  if (matchMedia("(max-width: 900px)").matches) {
    get(".preview").scrollIntoView({block: "start"});
  }
  phase.textContent = "Starting";
  label.textContent = "SETUP";
  cue.textContent = "Allow camera access";
  detail.textContent = "The camera is used only for this session.";
  get("#title").textContent = "Starting camera";
  get("#instructions").textContent = cameraView === "front"
    ? "Face the camera with both arms in frame." : "Keep your whole body visible from the side.";
  try {
    const media = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false,
    });
    if (generation !== id) {
      media.getTracks().forEach(track => track.stop());
      return;
    }
    stream = media;
    media.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (generation === id) fail(new Error("Camera disconnected"));
    });
    video.srcObject = media;
    get("#offline").hidden = true;
    live.textContent = "Camera on";
    live.classList.add("searching");
    get("#mirror").hidden = video.hidden = live.hidden = false;
    get("#intro").hidden = true;
    cue.textContent = "Loading pose tracker";
    await video.play();
    if (generation !== id) return;
    const tracker = await FitDuelEngine.create({
      cameraView,
      onPreview(points, width, height, frame) {
        overlay.hidden = false;
        const { label, hint, nearEdge } = drawPose(overlay, points, width, height, cameraView === "front", frame);
        if (live.textContent !== label) live.textContent = label;
        live.classList.toggle("searching", !points.length || !!hint || nearEdge);
        missingJoint = hint;
      },
      onFrame: render,
      onRepEvent: event => { if (event.valid) chime(); },
    });
    if (generation !== id) return tracker.destroy();
    engine = tracker;
    finish.textContent = "Finish session";
    get("#score").hidden = false;
    get("#title").textContent = goal.mode === "reps" ? goal.reps+" rep goal" : goal.mode === "timed" ? duration(goal.timed)+" challenge" : "Free play";
    get("#instructions").textContent = cameraView === "front"
      ? "Front view · Depth only. Keep both arms visible. Recalibrating preserves your score."
      : "Keep your full body in view. Recalibrating preserves your score.";
    function loop(ts: number) {
      if (generation !== id) return;
      try {
        showTime();
        if (goal.mode === "timed" && elapsed() >= goal.timed) return stop();
        if (video.readyState >= 2 && video.currentTime !== previousVideoTime) {
          previousVideoTime = video.currentTime;
          const result = tracker.processVideoFrame(video, ts);
          if (goal.mode === "reps" && result.rep.count >= goal.reps) return stop();
        }
        frame = requestAnimationFrame(loop);
      } catch (error) {
        fail(error);
      }
    }
    frame = requestAnimationFrame(loop);
  } catch (error) {
    if (generation === id) fail(error);
  }
}

start.addEventListener("click", begin);
finish.addEventListener("click", stop);
align.addEventListener("click", () => engine?.realign());
window.addEventListener("pagehide", () => { if (start.hidden) stop(); });
