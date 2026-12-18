import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import rules from "../../rulesets/pushup.v1.json";
import cases from "../../tests/fixtures/pushup.v1.json";
import { Calibrator } from "../src/calibrator";
import { PushupCounter } from "../src/counter";
import { deriveThresholds, isPlankOrientation, MAX_BODY_TILT_DEG } from "../src/geometry";
import { analyzePose } from "../src/poseAnalyzer";
import { Smoother } from "../src/smoother";

const { browser, match, server } = rules;
const thresholds = deriveThresholds(170, 175);

describe("FD-01.4 · approved push-up policy", () => {
  it("keeps the signed-off version immutable across formatting changes", () => {
    expect(rules).toMatchObject({
      exercise: "pushup", version: 1, release: cases.release, status: "approved",
      approval: { date: "2026-12-18", scope: "privateUnratedDuels" },
      match: { mode: "private", rated: false, players: 2 },
    });
    // A policy change gets a new version and its own fixtures. Retain this baseline.
    expect(createHash("sha256").update(JSON.stringify(rules)).digest("hex"))
      .toBe("577c1ccd11871f9662a4f115ac04a5b2be5f45c7b618aac415a36a5954a78511");
  });

  it("keeps the shared example in sync with the competition payload", () => {
    const example = cases.repMessage;
    expect(Object.keys(example).sort()).toEqual([...server.wire.fields].sort());
    expect(example).toMatchObject({
      v: server.wire.protocol, type: server.wire.type,
      confidenceBp: Math.round(0.925 * server.wire.confidenceScale),
      bottomCd: Math.round(89.5 * server.wire.angleScale),
      backCd: Math.round(168 * server.wire.angleScale),
    });
    expect(server.wire.fields).not.toContain("invalidReasons");
  });
});

describe("v1.0 · client defaults", () => {
  it.each([11, 13, 15, 23, 27])("uses joint %i in the weaker-side minimum", index => {
    const points = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.25, z: 0, visibility: 1 }));
    const pose: PoseLandmarkerResult = { landmarks: [points], worldLandmarks: [], close() {} };
    points[index]!.visibility = 0.49;
    points[index + 1]!.visibility = 0.5;
    expect(analyzePose(pose, 640, 480)).toMatchObject({
      side: "right", confidence: browser.visibility.minInclusive, ankle: [320, 120],
    });
    points[index]!.visibility = 0.5;
    expect(analyzePose(pose, 640, 480)?.side).toBe(browser.visibility.tieSide);
  });

  it("checks both segments at and just above the tilt threshold", () => {
    const rise = (degrees: number) => 100 * Math.tan(degrees * Math.PI / 180);
    expect(MAX_BODY_TILT_DEG).toBe(browser.geometry.maxRawTiltDegInclusive);
    expect(isPlankOrientation([0, 0], [100, rise(40)], [200, 0]).isPlank).toBe(true);
    expect(isPlankOrientation([0, rise(40.1)], [100, 0], [200, 0]).isPlank).toBe(false);
    expect(isPlankOrientation([0, 0], [100, 0], [200, rise(40.1)]).isPlank).toBe(false);
  });

  it.each(cases.calibration)("calibrates at the documented $elbow° / $back° baseline", row => {
    const hold = new Calibrator();
    const sample = (ms: number) => hold.update(row.elbow, row.back, 0.5, true, ms);
    for (const ms of [0, 500, 1000, 1499]) expect(sample(ms).calibrated).toBe(false);
    expect(sample(browser.calibration.continuousHoldMs).thresholds).toEqual({
      downThresh: row.down, upThresh: row.up, backStraightMin: row.backMin,
    });
  });

  it.each([[149.9, 155, 0.5], [150, 154.9, 0.5], [150, 155, 0.49]])(
    "restarts the hold at elbow %d, back %d, visibility %d", (elbow, back, visibility) => {
      const hold = new Calibrator();
      for (const ms of [0, 500, 1000]) hold.update(150, 155, 0.5, true, ms);
      expect(hold.update(elbow, back, visibility, true, 1499).progress).toBe(0);
      expect(hold.update(150, 155, 0.5, true, 1500).progress).toBe(0);
    },
  );

  it("matches the policy formulas for all 806 whole-degree calibration pairs", () => {
    const { down, up, back, minUpDownGapDeg } = browser.calibration;
    const limit = (angle: number, rule: typeof down) =>
      Math.min(rule.maxDeg, Math.max(rule.minDeg, angle - rule.subtractDeg));
    for (let elbow = 150; elbow <= 180; elbow++) {
      for (let hip = 155; hip <= 180; hip++) {
        const depth = limit(elbow, down);
        expect(deriveThresholds(elbow, hip)).toEqual({
          downThresh: depth,
          upThresh: Math.max(limit(elbow, up), depth + minUpDownGapDeg),
          backStraightMin: limit(hip, back),
        });
      }
    }
  });
});

describe("v1.0 · actual counter on smoothed input", () => {
  it.each(cases.attempts)("$name", ({ elbow, back, bottom, reasons }) => {
    const counter = new PushupCounter(thresholds);
    const events = [];
    for (const [i, angle] of elbow.entries()) {
      counter.update(angle, back?.[i] ?? 170);
      if (counter.completed) events.push(counter.completed);
    }
    const valid = reasons.length === 0;
    expect(events).toEqual(bottom === null ? [] : [{ bottom, valid }]);
    expect(counter.count).toBe(Number(bottom !== null && valid));
  });

  it("discards a partial rep and requires both straight arms and a valid back to rearm", () => {
    const c = new PushupCounter(thresholds, 7);
    c.update(90, 170);
    c.interrupt();
    for (const [arm, back] of [[155, 170], [156, 162], [90, 170], [156, 163]] as const) {
      c.update(arm, back);
      expect(c.completed).toBeNull();
      expect(c.count).toBe(7);
    }
    c.update(90, 170);
    expect(c.update(160, 170).count).toBe(8);
  });
});

// FD-02 will connect these policy inputs to the engine. These cases drive
// the counter and filters directly, without claiming the solo UI applies v1.
describe("v1.0 · recovery, cues and round-start contracts", () => {
  it.each(cases.visibilityLoss)("D1 · $lossMs ms loss → $outcome", row => {
    const c = new PushupCounter(thresholds);
    c.update(row.before, row.back);
    if (row.lossMs > browser.tracking.visibilityLoss.graceMsInclusive) c.interrupt();
    c.update(row.after, 170);
    c.update(160, 170);
    const result = !c.completed ? "cancel" : c.completed.valid ? "ok"
      : c.completed.bottom < thresholds.downThresh ? "back_form" : "shallow";
    expect(result).toBe(row.outcome);
  });

  it.each(cases.frameGaps)("D2 · filter history after $ms ms", ({ ms, resetFilters }) => {
    const filter = new Smoother();
    filter.update(90);
    if (ms > browser.tracking.interruptGapMsExclusive) filter.reset();
    expect(filter.update(170)).toBeCloseTo(resetFilters ? 170 : 122);
  });

  it("D3 · keeps both reasons and shows alignment first", () => {
    const failures = cases.attempts.filter(row => row.reasons.length);
    for (const row of failures) {
      const detected = browser.attempt.invalidReasonPriority.filter(reason =>
        reason === "back_form" ? row.back?.some(angle => angle < thresholds.backStraightMin)
          : row.bottom! >= thresholds.downThresh);
      expect(detected).toEqual(row.reasons);
    }
    expect(browser.attempt.liveCorrection).toBe("firstInvalidReasonOnly");
  });

  it("D3 · reconciles the 35-attempt example without adding overlapping failures twice", () => {
    const summary = browser.formSummary;
    const attempts = [
      ...Array.from({ length: 30 }, (): string[] => []),
      ["shallow"], ["shallow"], ["back_form"], ["back_form", "shallow"], ["back_form", "shallow"],
    ];
    const invalid = attempts.filter(reasons => reasons.length > 0);
    const shallow = invalid.filter(r => r.includes("shallow")).length;
    const back = invalid.filter(r => r.includes("back_form")).length;
    const both = invalid.filter(r => r.length === 2).length;
    expect([shallow, back, both]).toEqual([4, 3, 2]);
    expect(invalid).toHaveLength(shallow + back - both);
    expect(((1 - invalid.length / attempts.length) * 100).toFixed(1)).toBe("85.7");
    expect(summary.accuracyWhenEmpty).toBeNull();
    expect(browser.formSummary.countInvalidOncePerAttempt).toBe(true);
  });

  it.each(cases.roundStart)("D4 · $name", ({ topMs, elbow, back, score }) => {
    const c = new PushupCounter(thresholds);
    c.update(90, 170); // countdown descent
    if (match.onGo.clearCandidate && match.onGo.requireFreshTop) c.interrupt();
    if (topMs >= 0) c.update(elbow, back);
    expect(c.completed).toBeNull();
    c.update(90, 170);
    expect(c.update(170, 170).count).toBe(score);
    expect(c.completed?.valid ?? false).toBe(Boolean(score));
  });
});
