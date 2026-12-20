import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ai = dirname(fileURLToPath(import.meta.url));
const output = join(ai, "public", "vision");
const runtimeDir = join(ai, "node_modules", "@mediapipe", "tasks-vision");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const { model, runtime, rules } = json(join(ai, "vision-assets.lock.json"));
const modelPath = join(ai, "..", model.filename);
const modelHelp = "Run npm run model:fetch in ai, or supply the pinned model in the project root.";

function checked(bytes, name, expected) {
  const hash = sha256(bytes);
  if (hash !== expected) {
    throw new Error(`SHA-256 mismatch for ${name}. Expected ${expected}, got ${hash}.`);
  }
  return bytes;
}

function readAsset(path, expected) {
  if (!existsSync(path)) throw new Error(`Missing file: ${path}`);
  return checked(readFileSync(path), path, expected);
}

async function fetchModel() {
  if (existsSync(modelPath)) {
    readAsset(modelPath, model.sha256);
    console.log("The local model already matches the pin.");
    return;
  }
  const response = await fetch(model.url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Model download failed (HTTP ${response.status}).`);
  const bytes = checked(Buffer.from(await response.arrayBuffer()), model.filename, model.sha256);
  // Verify before writing. Never replace an existing local model.
  writeFileSync(modelPath, bytes, { flag: "wx" });
  console.log(`Verified and saved ${model.filename}.`);
}

function prepare(verifyOnly) {
  const pkg = json(join(ai, "package.json"));
  const installed = json(join(runtimeDir, "package.json"));
  if (installed.version !== runtime.version || pkg.dependencies["@mediapipe/tasks-vision"] !== runtime.version) {
    throw new Error(`Expected @mediapipe/tasks-vision ${runtime.version}. Run npm ci in ai.`);
  }
  readAsset(join(runtimeDir, "vision_bundle.mjs"), runtime.bundleSha256);
  if (!existsSync(modelPath)) throw new Error(`Missing ${model.filename}. ${modelHelp}`);
  const files = new Map([[model.filename, readAsset(modelPath, model.sha256)]]);
  for (const [name, hash] of Object.entries(runtime.wasmFiles)) {
    files.set(`wasm/${name}`, readAsset(join(runtimeDir, "wasm", name), hash));
  }

  const policy = json(join(ai, "..", "rulesets", rules.filename));
  checked(JSON.stringify(policy), rules.filename, rules.sha256);
  // Hash engine sources in a stable order, independent of checkout line endings.
  const sources = ["calibrator", "cameraInput", "competitionAdapter", "counter", "engine", "formSummary", "front", "geometry", "index", "poseAnalyzer", "rules", "session", "smoother", "types", "visionAssets"];
  const engine = sources.map(name => [
    name, readFileSync(join(ai, "src", name + ".ts"), "utf8").replaceAll("\r\n", "\n"),
  ]);
  const manifest = {
    schemaVersion: 1,
    engine: { version: pkg.version, sourceSha256: sha256(JSON.stringify(engine)) },
    rules: { ...rules, version: policy.version, release: policy.release, status: policy.status },
    model: { filename: model.filename, version: model.version, sha256: model.sha256 },
    runtime: { package: installed.name, ...runtime },
  };
  // Validate every input before updating the generated directory. Write the manifest last.
  files.set("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
  if (!verifyOnly) mkdirSync(join(output, "wasm"), { recursive: true });
  for (const [name, bytes] of files) {
    const path = join(output, name);
    if (!verifyOnly) writeFileSync(path, bytes);
    readAsset(path, sha256(bytes));
  }
  console.log(`Verified ${model.filename}, MediaPipe ${runtime.version} and v${policy.release} rules. Manifest: public/vision/manifest.json`);
}

try {
  const mode = process.argv[2];
  if (mode === "--fetch-model") await fetchModel();
  else if (!mode || mode === "--verify") prepare(mode === "--verify");
  else throw new Error("Use npm run model:fetch, assets:prepare or assets:verify.");
} catch (error) {
  console.error("FitDuel assets:", error.message, error.cause?.message ?? "");
  process.exitCode = 1;
}
