import "./icons";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const pressed = (button: HTMLElement, value: boolean) => button.setAttribute("aria-pressed", String(value));
const modes = { free: "Free play", reps: "Rep goal", timed: "Timed" };
type Mode = keyof typeof modes;
export const goal = {mode: "free" as Mode, reps: 10, timed: 60};
export let cameraView: "side" | "front" = "side";
type Entry = {mode: Mode; count: number; seconds: number; date: number};
const historyKey = "fitduel.sessions";
const preferences = ["audioSetting","mirrorSetting","saveSetting"];
function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string) {
  try { localStorage.setItem(key,value); } catch { /* Private browsing may limit storage. */ }
}
function entries(): Entry[] {
  try {
    const data = JSON.parse(read(historyKey) ?? "[]");
    return Array.isArray(data) ? data.filter(s => s && Object.hasOwnProperty.call(modes,s.mode)
      && [s.seconds,s.date,s.count].every(Number.isFinite)).slice(0,50) : [];
  } catch { return []; }
}
const sessions = entries();
export function save(count: number, seconds: number) {
  if (!$<HTMLInputElement>("saveSetting").checked) return;
  sessions.unshift({mode:goal.mode, count, seconds, date:Date.now()});
  sessions.splice(50);
  store(historyKey,JSON.stringify(sessions));
}
export function duration(seconds: number) {
  return [Math.floor(seconds/60),seconds%60].map(n => String(n).padStart(2,"0")).join(":");
}
function row(parent: string, name: string, value: string, subtitle = "") {
  const item = document.createElement("div");
  item.className = "row";
  const title = document.createElement("div");
  title.textContent = name;
  const caption = document.createElement("small");
  caption.textContent = subtitle;
  title.append(caption);
  const score = document.createElement("strong");
  score.textContent = value;
  item.append(title,score);
  $(parent).append(item);
}
function historyView(show: boolean) {
  pressed($("newTab"), !show);
  pressed($("historyTab"), show);
  $("history").hidden = !show;
  $("setup").hidden = $("actions").hidden = show;
  $("history").replaceChildren();
  if (show) for (const s of sessions) {
    row("history",modes[s.mode],s.count+" reps",new Date(s.date).toLocaleDateString()+" · "+duration(s.seconds));
  }
}
$("newTab").onclick = () => historyView(false);
$("duel").onclick = () => window.location.assign("/duel.html");
$("historyTab").onclick = () => historyView(true);
const defaultTitle = $("title").textContent;
const defaultHint = $("instructions").textContent;
const sideGuide = $("guide-text").textContent;
function showView(view: typeof cameraView) {
  cameraView = view;
  const front = view === "front";
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach(b => pressed(b, b.dataset.view === view));
  $("side-guide").hidden = front;
  $("front-guide").hidden = !front;
  $("title").textContent = front ? "Front view · Solo beta" : defaultTitle;
  $("instructions").textContent = front
    ? "Place the camera low and directly in front. Keep both shoulders, elbows and hands in view."
    : defaultHint;
  $("guide-title").textContent = front ? "Set up a front view" : "Set up a side view";
  $("guide-text").textContent = front
    ? "Face a low, level camera. Keep both arms in frame, even at the bottom of each rep. Keep your hands planted. This view estimates depth only. Choose Side view for back alignment."
    : sideGuide;
}
document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach(button => {
  button.onclick = () => {
    if (!$("setup").hidden) showView(button.dataset.view === "front" ? "front" : "side");
  };
});
function reset() {
  if ($("start").hidden) return;
  historyView(false);
  $("session").hidden = $("reset").hidden = $("score").hidden = true;
  $("tabs").hidden = false;
  $("start").textContent = "Start camera";
  showView(cameraView);
}
$("reset").onclick = $("train").onclick = reset;
document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach(button => {
  button.onclick = () => {
    const mode = button.dataset.mode as Mode;
    goal.mode = mode;
    document.querySelectorAll("[data-mode]").forEach(b => pressed(b as HTMLElement,button===b));
    const choices = $("choices");
    choices.replaceChildren();
    choices.hidden = mode === "free";
    if (mode === "free") return;
    for (const value of mode === "reps" ? [5,10,20,30] : [30,60,90,120]) {
      const option = document.createElement("button");
      option.textContent = mode === "reps" ? value+" reps" : duration(value);
      pressed(option,goal[mode] === value);
      option.onclick = () => {
        goal[mode] = value;
        choices.querySelectorAll("button").forEach(b => pressed(b,b===option));
      };
      choices.append(option);
    }
  };
});
const dialog = document.querySelector("dialog")!;
document.querySelectorAll<HTMLButtonElement>("[data-open]").forEach(button => {
  button.onclick = () => {
    dialog.querySelectorAll("section").forEach(section => section.hidden = section.id !== button.dataset.open);
    $("totals").replaceChildren();
    row("totals","Sessions",String(sessions.length));
    row("totals","Valid reps",String(sessions.reduce((n,s)=>n+s.count,0)));
    row("totals","Best session",String(Math.max(0,...sessions.map(s=>s.count)))+" reps");
    row("totals","Training time",duration(sessions.reduce((n,s)=>n+s.seconds,0)));
    dialog.showModal();
  };
});
$("close").onclick = () => dialog.close();
$("collapse").onclick = () => document.body.classList.toggle("compact");
$("expand").onclick = () => pressed($("expand"),document.body.classList.toggle("focus"));

let audio: AudioContext | undefined;
const sound = $<HTMLInputElement>("audioSetting");
const mirror = $<HTMLInputElement>("mirrorSetting");
export function enableAudio() {
  if (!sound.checked || !window.AudioContext) return;
  try {
    audio ??= new AudioContext();
    void audio.resume().catch(()=>{});
  } catch { /* Audio is optional. */ }
}
export function chime() {
  if (!sound.checked || audio?.state !== "running") return;
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  tone.frequency.value = 760;
  gain.gain.setValueAtTime(.08,audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(.001,audio.currentTime+.16);
  tone.connect(gain).connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime+.17);
}
function reflect() {
  pressed($("sound"),sound.checked);
  pressed($("mirror"),mirror.checked);
  document.querySelector("video")!.classList.toggle("mirrored",mirror.checked);
}
for (const key of preferences) {
  const input = $<HTMLInputElement>(key);
  input.checked = read("fitduel."+key) !== "false";
  input.onchange = () => {
    store("fitduel."+key,String(input.checked));
    reflect();
    if (input === sound) enableAudio();
  };
}
reflect();
$("sound").onclick = () => sound.click();
$("mirror").onclick = () => mirror.click();
