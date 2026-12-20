import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pins from "../vision-assets.lock.json";
import pkg from "../package.json";
import lock from "../package-lock.json";

const ai = fileURLToPath(new URL("../", import.meta.url));
const sha = (data: string) => createHash("sha256").update(data).digest("hex");

it("pins the installed MediaPipe version and every browser runtime file", () => {
  const name = "@mediapipe/tasks-vision";
  const installed = join(ai, "node_modules", name);
  expect(pkg.dependencies[name]).toBe(pins.runtime.version);
  expect(lock.packages["node_modules/@mediapipe/tasks-vision"].version).toBe(pins.runtime.version);
  expect(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version).toBe(pins.runtime.version);
  const files = { "vision_bundle.mjs": pins.runtime.bundleSha256,
    ...Object.fromEntries(Object.entries(pins.runtime.wasmFiles).map(([file, hash]) => ["wasm/" + file, hash])) };
  for (const [file, digest] of Object.entries(files)) {
    const bytes = readFileSync(join(installed, file));
    expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(digest);
  }
});

// Use tiny local stand-ins so the CLI can be exercised without a network, camera
// or a real model. Never modify the checkout or the installed dependencies.
describe("asset preparation", () => {
  let root: string;
  const run = (...args: string[]) => spawnSync(process.execPath, [join(root, "ai/prepare-assets.mjs"), ...args], {
    cwd: root, encoding: "utf8",
  });
  const write = (path: string, value: string) => writeFileSync(join(root, path), value);
  const output = "ai/public/vision/";
  const mediapipe = "ai/node_modules/@mediapipe/tasks-vision/";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "fitduel-assets-"));
    mkdirSync(join(root, mediapipe, "wasm"), { recursive: true });
    mkdirSync(join(root, "rulesets"));
    cpSync(join(ai, "src"), join(root, "ai/src"), { recursive: true });
    cpSync(join(ai, "prepare-assets.mjs"), join(root, "ai/prepare-assets.mjs"));
    cpSync(join(ai, "../rulesets", pins.rules.filename), join(root, "rulesets", pins.rules.filename));
    write("ai/package.json", JSON.stringify(pkg));
    write(mediapipe + "package.json", JSON.stringify({ name: "@mediapipe/tasks-vision", version: pins.runtime.version }));
    write(mediapipe + "vision_bundle.mjs", "bundle");
    write(mediapipe + "wasm/test.wasm", "wasm");
    write("ai/vision-assets.lock.json", JSON.stringify({
      model: { ...pins.model, sha256: sha("model") },
      runtime: { version: pins.runtime.version, bundleSha256: sha("bundle"), wasmFiles: { "test.wasm": sha("wasm") } },
      rules: pins.rules,
    }));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("explains offline setup when the model is missing", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm run model:fetch");
  });

  it("refuses a bad source without overwriting a working copy or the user's file", () => {
    write(pins.model.filename, "model");
    expect(run().status).toBe(0);
    write(pins.model.filename, "wrong");
    expect(run().stderr).toContain("SHA-256 mismatch");
    expect(run("--fetch-model").status).toBe(1);
    expect(readFileSync(join(root, pins.model.filename), "utf8")).toBe("wrong");
    expect(readFileSync(join(root, output, pins.model.filename), "utf8")).toBe("model");
  });

  it.each([mediapipe + "wasm/test.wasm", mediapipe + "vision_bundle.mjs", "rulesets/" + pins.rules.filename])(
    "blocks changed input %s", path => {
      write(pins.model.filename, "model");
      write(path, "{}");
      expect(run().stderr).toContain("SHA-256 mismatch");
    },
  );

  it("rejects a different installed version", () => {
    write(mediapipe + "package.json", '{"version":"0.0.1"}');
    expect(run().stderr).toContain("npm ci");
  });

  it("produces a deterministic manifest and detects tampering without repairing during verification", () => {
    write(pins.model.filename, "model");
    expect(run().status).toBe(0);
    const manifest = () => readFileSync(join(root, output, "manifest.json"), "utf8");
    const first = manifest();
    expect(JSON.parse(first)).toMatchObject({
      engine: { version: pkg.version, sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      rules: { status: "approved", release: "1.0", sha256: pins.rules.sha256 },
      model: { version: pins.model.version, sha256: sha("model") },
      runtime: { version: pins.runtime.version, wasmFiles: { "test.wasm": sha("wasm") } },
    });
    write(output + "wasm/test.wasm", "corrupt");
    expect(run("--verify").status).toBe(1);
    expect(readFileSync(join(root, output, "wasm/test.wasm"), "utf8")).toBe("corrupt");
    expect(run().status).toBe(0);
    expect(run("--verify").status).toBe(0);
    expect(manifest()).toBe(first);
    for (const name of ["competitionAdapter", "engine", "session", "front", "cameraInput"]) {
      write(`ai/src/${name}.ts`, "// changed");
      expect(run("--verify").status).toBe(1);
      expect(run().status).toBe(0);
    }
  }, 15_000);
});
