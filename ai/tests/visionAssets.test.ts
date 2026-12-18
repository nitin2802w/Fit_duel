import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadVisionAssets } from "../src/visionAssets";

const paths = { wasmLoaderPath: "/vision/wasm/test.js", wasmBinaryPath: "/vision/wasm/test.wasm" };
const model = "/vision/model.task";
vi.mock("../vision-assets.lock.json", async () => {
  const { createHash } = await import("node:crypto");
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  return { default: {
    model: { sha256: hash("model.task") },
    runtime: { wasmFiles: { "test.js": hash("test.js"), "test.wasm": hash("test.wasm") } },
  } };
});

const request = vi.fn<[URL, RequestInit], Promise<Response>>();
const response = (url: URL) => new Response(url.pathname.split("/").pop());

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("document", { baseURI: "http://127.0.0.1/" });
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reloads a stale model once and provides verified bytes with disposable runtime URLs", async () => {
  request.mockImplementation(async (url, options) =>
    url.pathname === model && options.cache !== "reload" ? new Response("stale") : response(url));
  const release = vi.spyOn(URL, "revokeObjectURL");
  const assets = await loadVisionAssets(paths, model);
  try {
    expect(new TextDecoder().decode(assets.modelAssetBuffer)).toBe("model.task");
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls.every(([url]) => url.searchParams.has("sha256"))).toBe(true);
    expect(assets.fileset.wasmLoaderPath).toMatch(/^blob:/);
    expect(assets.fileset.wasmBinaryPath).toMatch(/^blob:/);
  } finally {
    assets.release();
  }
  expect(release).toHaveBeenCalledTimes(2);
});

it.each([model, paths.wasmLoaderPath, paths.wasmBinaryPath])(
  "refuses to initialize with a persistent mismatch in %s", async damaged => {
    const blobs = vi.spyOn(URL, "createObjectURL");
    request.mockImplementation(async url => url.pathname === damaged ? new Response("wrong") : response(url));
    await expect(loadVisionAssets(paths, model)).rejects.toThrow("Unable to verify");
    expect(request.mock.calls.filter(([url]) => url.pathname === damaged).map(([, o]) => o.cache))
      .toEqual(["default", "reload"]);
    expect(blobs).not.toHaveBeenCalled();
  },
);
