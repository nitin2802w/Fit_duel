import { copyFileSync, cpSync, mkdirSync, existsSync } from "node:fs";

const model = "../pose_landmarker_lite.task";
if (!existsSync(model)) throw new Error("Place pose_landmarker_lite.task in the Fit_duel project root before starting.");
mkdirSync("public/vision", { recursive: true });
copyFileSync(model, "public/vision/pose_landmarker_lite.task");
cpSync("node_modules/@mediapipe/tasks-vision/wasm", "public/vision/wasm", { recursive: true });
