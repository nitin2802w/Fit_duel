import lock from "../vision-assets.lock.json";

type VisionPaths = { wasmLoaderPath: string; wasmBinaryPath: string };

// The expected hashes come from the app bundle, independently of public/vision.
// Retry a stale cache entry once. Give MediaPipe the exact bytes we checked.
async function verifiedBytes(path: string, digest: string): Promise<ArrayBuffer> {
  const url = new URL(path, document.baseURI);
  url.searchParams.set("sha256", digest);
  for (const cache of ["default", "reload"] as const) {
    const response = await fetch(url, { cache });
    if (!response.ok) continue;
    const bytes = await response.arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (Array.from(hash, b => b.toString(16).padStart(2, "0")).join("") === digest) return bytes;
  }
  throw new Error(`Unable to verify ${url.pathname}. Run npm run assets:prepare and retry.`);
}

function runtimeBytes(path: string) {
  const name = new URL(path, document.baseURI).pathname.split("/").pop()!;
  const pins: Record<string, string> = lock.runtime.wasmFiles;
  const digest = pins[name];
  if (typeof digest !== "string") throw new Error(`Unrecognized MediaPipe asset: ${name}`);
  return verifiedBytes(path, digest);
}

export async function loadVisionAssets(paths: VisionPaths, modelPath: string) {
  const [model, loader, binary] = await Promise.all([
    verifiedBytes(modelPath, lock.model.sha256),
    runtimeBytes(paths.wasmLoaderPath),
    runtimeBytes(paths.wasmBinaryPath),
  ]);
  const wasmLoaderPath = URL.createObjectURL(new Blob([loader], { type: "text/javascript" }));
  const wasmBinaryPath = URL.createObjectURL(new Blob([binary], { type: "application/wasm" }));
  return {
    fileset: { wasmLoaderPath, wasmBinaryPath },
    modelAssetBuffer: new Uint8Array(model),
    release() {
      URL.revokeObjectURL(wasmLoaderPath);
      URL.revokeObjectURL(wasmBinaryPath);
    },
  };
}
