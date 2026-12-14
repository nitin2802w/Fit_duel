import { FitDuelEngine, type FrameResult } from "./index";

const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const video = get<HTMLVideoElement>("video");
const progress = get<HTMLProgressElement>("progress");
const start = get("#start");
const finish = get("#finish");
const align = get("#align");
const cue = get("#cue");
const detail = get("#detail");
const phase = get("#phase");
const label = get("#label");
const count = get("#count");
const time = get("#time");

let generation = 0;
let stream: MediaStream | undefined;
let engine: FitDuelEngine | undefined;
let frame = 0;
let started: number | undefined;
let rejected = 0;
let previousVideoTime = -1;

function release() {
  generation++;
  cancelAnimationFrame(frame);
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  video.srcObject = null;
  engine?.destroy();
  engine = undefined;
  video.hidden = get("#live").hidden = finish.hidden = align.hidden = progress.hidden = true;
  get("#intro").hidden = start.hidden = false;
}

function showTime() {
  const seconds = started === undefined ? 0 : Math.floor((performance.now() - started) / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  time.textContent = pad(Math.floor(seconds / 60)) + ":" + pad(seconds % 60);
}

function stop() {
  showTime();
  release();
  phase.textContent = "Finished";
  get("#title").textContent = started === undefined ? "Setup ended" : "Session complete";
  get("#instructions").textContent = "Camera off. Start again whenever you are ready.";
  label.textContent = "SESSION SUMMARY";
  cue.textContent = count.textContent + (count.textContent === "1" ? " valid rep" : " valid reps");
  detail.textContent = rejected + " completed attempts rejected for depth or form.";
  start.textContent = "Start again";
}

function fail(error: unknown) {
  release();
  phase.textContent = "Paused";
  get("#title").textContent = "Camera off";
  get("#instructions").textContent = "Your current score is shown. Retrying starts a new session.";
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
  count.textContent = String(result.rep.count);
  const aligning = result.appState === "ALIGN";
  progress.hidden = !aligning;
  progress.value = result.calibrationProgress;
  align.hidden = aligning;
  phase.textContent = aligning ? "Calibrating" : "Tracking";
  label.textContent = aligning ? "ALIGNMENT" : "LIVE FEEDBACK";
  let message: string = result.rep.feedback;
  if (aligning) {
    message = !result.detected ? "Show your full body"
      : !result.isPlank ? "Get into a high plank"
      : (result.elbowAngle ?? 0) < 150 ? "Straighten your arms"
      : (result.backAngle ?? 0) < 155 ? "Line up shoulders, hips and feet"
      : "Hold steady";
    detail.textContent = "Stay side-on with your feet in view for 1.5 seconds.";
  } else {
    started ??= performance.now();
    if (result.rep.stage === "down" && message === "Go!") message = "Push back up";
    detail.textContent = !result.detected || !result.isPlank
      ? "Return to a straight-arm plank to resume."
      : "Lower your body, then fully extend your arms.";
  }
  if (cue.textContent !== message) cue.textContent = message;
  showTime();
}

async function begin() {
  if (start.hidden) return;
  const id = ++generation;
  rejected = 0;
  previousVideoTime = -1;
  started = undefined;
  count.textContent = "0";
  showTime();
  start.hidden = true;
  finish.hidden = false;
  finish.textContent = "Cancel";
  phase.textContent = "Starting";
  label.textContent = "SETUP";
  cue.textContent = "Allow camera access";
  detail.textContent = "The camera is used only for this session.";
  get("#title").textContent = "Starting camera";
  get("#instructions").textContent = "Keep your whole body visible from the side.";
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
    video.hidden = get("#live").hidden = false;
    get("#intro").hidden = true;
    cue.textContent = "Loading pose tracker";
    await video.play();
    if (generation !== id) return;
    const tracker = await FitDuelEngine.create({
      onFrame: render,
      onRepEvent: event => { if (!event.valid) rejected++; },
    });
    if (generation !== id) return tracker.destroy();
    engine = tracker;
    finish.textContent = "Finish session";
    function loop(ts: number) {
      if (generation !== id) return;
      try {
        if (video.readyState >= 2 && video.currentTime !== previousVideoTime) {
          previousVideoTime = video.currentTime;
          tracker.processVideoFrame(video, ts);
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
