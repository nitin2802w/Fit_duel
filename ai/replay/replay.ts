import { deepStrictEqual } from "node:assert/strict";
import { decodePose, type Pose } from "./landmarks.js";
import { PushupSession } from "../src/session.js";
import { createCompetitionAdapter, type CompetitionRepMessage } from "../src/competitionAdapter.js";
import type { FrameResult, RepEvent } from "../src/types.js";

type Frame = { atMs: number; pose: Pose };

export interface ReplayCase {
  name: string;
  cameraView: "side" | "front";
  width: number;
  height: number;
  goAtMs: number | undefined;
  frames: Frame[];
  expected: unknown;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected an object for ${field}`);
  }
  return value as Record<string, unknown>;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Expected a positive integer for ${field}`);
  }
  return value;
}

export function parseSuite(input: unknown): ReplayCase[] {
  const suite = object(input, "suite");
  const width = positiveInteger(suite.width, "width");
  const height = positiveInteger(suite.height, "height");
  const poses = new Map(Object.entries(object(suite.poses, "poses"))
    .map(([key, rows]) => [key, decodePose(rows, key)]));
  if (!Array.isArray(suite.cases) || !suite.cases.length) throw new Error("Expected at least one replay case");
  const names = new Set<string>();
  return suite.cases.map((item: unknown, i: number) => {
    const { name, frames: entries, goAtMs, expected, cameraView = "side" } = object(item, `case ${i + 1}`);
    if (cameraView !== "side" && cameraView !== "front") throw new Error("Unknown camera view");
    if (cameraView === "front" && goAtMs !== undefined) throw new Error("Front view is solo only");
    if (typeof name !== "string" || !name.trim() || names.has(name)) {
      throw new Error(`Missing or duplicate name for case ${i + 1}`);
    }
    names.add(name);
    if (goAtMs !== undefined && (typeof goAtMs !== "number" || !Number.isFinite(goAtMs) || goAtMs < 0)) {
      throw new Error(`${name} has an invalid GO time`);
    }
    if (!Array.isArray(entries) || !entries.length) throw new Error(`${name} needs frames`);
    const frames: Frame[] = [];
    let previous = -1;
    for (const entry of entries) {
      if (!Array.isArray(entry) || (entry.length !== 2 && entry.length !== 4)) {
        throw new Error(`${name} expects [atMs, pose] or [atMs, pose, count, intervalMs]`);
      }
      const [start, key, count = 1, interval = 1] = entry;
      const pose = poses.get(key);
      if (!pose) throw new Error(`${name} refers to unknown pose ${key}`);
      positiveInteger(count, "count");
      if (!Number.isFinite(start) || !Number.isFinite(interval) || interval <= 0 || frames.length + count > 100_000) {
        throw new Error(`${name} has invalid timing or too many frames`);
      }
      for (let j = 0; j < count; j++) {
        const atMs = start + j * interval;
        if (!Number.isFinite(atMs) || atMs < 0 || atMs <= previous) {
          throw new Error(`${name} requires strictly increasing nonnegative timestamps`);
        }
        frames.push({ atMs, pose });
        previous = atMs;
      }
    }
    return { name, width, height, goAtMs, cameraView, frames, expected: object(expected, `${name}.expected`) };
  });
}

export function replay(test: ReplayCase) {
  const { width, height, goAtMs, frames } = test;
  const events: RepEvent[] = [];
  const messages: CompetitionRepMessage[] = [];
  let nextId = 1;
  const convert = createCompetitionAdapter({
    matchId: "00000000-0000-4000-8000-000000000000",
    epoch: 1,
    createEventId: () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`,
  });
  const session = new PushupSession({
    ...(goAtMs === undefined ? { mode: "solo", cameraView: test.cameraView } : { mode: "competition" }),
    onRepEvent(event) {
      events.push(event);
      const message = convert(event);
      if (message) messages.push(message);
    },
  });
  let scheduled = false;
  let last: FrameResult | undefined;
  const cues: [number, string][] = [];
  for (const { atMs, pose } of frames) {
    const result = session.processFrame(atMs, width, height, () => pose);
    if (goAtMs !== undefined && !scheduled && result.appState === "TRACKING") {
      if (atMs >= goAtMs) throw new Error(`${test.name} must calibrate before GO`);
      session.startRound({ goAtMs });
      scheduled = true;
    }
    if (last?.rep.feedback !== result.rep.feedback || last.appState !== result.appState) {
      cues.push([atMs, result.appState === "ALIGN" ? "ALIGN" : result.rep.feedback]);
    }
    last = result;
  }
  if (!last || (goAtMs !== undefined && (!scheduled || frames[frames.length - 1]!.atMs < goAtMs))) {
    throw new Error(`${test.name} did not reach GO`);
  }
  return {
    phase: last.round?.phase ?? last.appState,
    count: last.rep.count,
    cues,
    events,
    messages,
    summary: session.formSummary,
  };
}

export function verifyCase(test: ReplayCase) {
  const trace = replay(test);
  // Compare full-precision traces first. Round only the fixture's display angles.
  deepStrictEqual(replay(test), trace);
  const report = {
    ...trace,
    events: trace.events.map(event => ({
      ...event,
      elbowAngle: Number(event.elbowAngle.toFixed(4)),
      backAngle: event.backAngle === null ? null : Number(event.backAngle.toFixed(4)),
    })),
  };
  deepStrictEqual(report, test.expected);
  return report;
}
