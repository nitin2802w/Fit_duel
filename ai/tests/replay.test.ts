import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import fixtures from "../../tests/fixtures/replay.v1.json";
import { parseSuite, replay, verifyCase } from "../replay/replay";

const cases = parseSuite(fixtures);
const ai = fileURLToPath(new URL("../", import.meta.url));

describe("FD-02.6 · camera-free replay", () => {
  it.each(cases)("$name matches the expected trace twice", test => {
    expect(verifyCase(test)).toEqual(test.expected);
  });

  it("rejects bad landmarks and timing instead of silently skipping a frame", () => {
    const test = fixtures.cases[0]!;
    for (const frames of [
      [[0, "top"], [0, "deep"]], [[100, "top"], [90, "top"]], [[-1, "top"]],
      [[0, "unknown"]], [[0, "top", 2, 0]], [[0, "top", 1.1, 10]], [[0, "top", 100001, 10]],
    ]) {
      expect(() => parseSuite({ ...fixtures, cases: [{ ...test, frames }] })).toThrow();
    }
    for (const top of [[[11, -1, 0, Infinity]], [[33, 0, 0, 1]], [[11, 0, 0, 1], [11, 1, 1, 1]]]) {
      expect(() => parseSuite({ ...fixtures, poses: { ...fixtures.poses, top } })).toThrow();
    }
    expect(() => parseSuite({ ...fixtures, width: 0 })).toThrow("width");
    expect(() => parseSuite({ ...fixtures, cases: [] })).toThrow("case");
    expect(() => parseSuite({ ...fixtures, cases: [test, test] })).toThrow("duplicate");
    expect(() => replay({ ...cases[0]!, goAtMs: 500 })).toThrow("calibrate before GO");
  });

  it("prints identical JSON across fresh processes and fails on a deliberately wrong score", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [
      join(ai, "node_modules/vite-node/vite-node.mjs"), "--script", "replay/cli.ts", ...args,
    ], { cwd: ai, encoding: "utf8", timeout: 15_000 });
    const first = run("--json");
    const second = run("--json");
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    expect(first.stdout).toBe(second.stdout);
    expect(JSON.parse(first.stdout)).toHaveLength(cases.length);
    const dir = mkdtempSync(join(tmpdir(), "fitduel-replay-"));
    try {
      const file = join(dir, "wrong-score.json");
      const test = fixtures.cases[0]!;
      writeFileSync(file, JSON.stringify({
        ...fixtures, cases: [{ ...test, expected: { ...test.expected, count: 999 } }],
      }));
      const mismatch = run(file);
      expect(mismatch.status).toBe(1);
      expect(mismatch.stderr).toContain(`Replay mismatch in ${test.name}`);
      expect(mismatch.stderr).toContain("999");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 50_000);
});
