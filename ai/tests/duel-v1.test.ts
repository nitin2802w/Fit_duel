import { describe, expect, it } from "vitest";
import { match, server } from "../../rulesets/pushup.v1.json";
import cases from "../../tests/fixtures/pushup.v1.json";

// Policy examples for the future M4/M7 implementation. All clocks are in ms
// relative to GO. Corroboration is a fixture input until I-07 is resolved.
describe("private duel v1.0 · delivery eligibility (D5)", () => {
  it.each(cases.delivery)(
    "completion $completionMs, arrival $receiptMs, corroborated $corroborated",
    ({ completionMs, receiptMs, corroborated, eligible }) => {
      const end = match.durationMs;
      const grace = server.submissionGrace;
      const completedInRound = completionMs >= 0 && completionMs < end;
      const deliveryInTime = receiptMs >= 0 && receiptMs <= end + grace.durationMsInclusive;
      const supported = receiptMs < end || corroborated;
      expect(completedInRound && deliveryInTime && supported).toBe(eligible);
    },
  );

  it("uses the gateway clock and closes intake before settling", () => {
    expect(server.clock).toBe("trustedGatewayReceiptTime");
    expect(server.submissionGrace).toMatchObject({
      startsAt: "endsAt", requiresCorroboratedPreBuzzerCompletion: true,
      clientTimestampAloneSufficient: false, extendsPlay: false,
      settleAfter: "receiptWindowClosedAndEligibleSubmissionsProcessed",
    });
    expect(match.allowOfflineSubmissions).toBe(false);
    expect(match.graceMs).toBe(10_000);
    expect(server.submissionGrace.durationMsInclusive).toBe(300);
  });
});

describe("private duel v1.0 · scoring and monitoring (D6)", () => {
  const monitor = server.cadenceMonitoring;

  it("keeps pace flags out of rejection reasons and sanctions", () => {
    expect(server.decisionOrder).toEqual(["local_invalid", "low_confidence", "ok"]);
    expect(monitor).toMatchObject({
      mode: "monitorOnly", affectsScore: false, allowSanctionsForSpeedAlone: false,
      scope: "acceptedRepsPerPlayerPerMatch",
    });
    expect(server.deduplicateBy).toEqual(["matchId", "playerId", "eventId"]);
    expect(server.sequenceScope).toEqual(["matchId", "playerId"]);
  });

  it.each(cases.cadence)("$name", ({ prior, at, short, burst }) => {
    const last = prior[prior.length - 1];
    const inWindow = prior.filter(t => t > at - monitor.rollingWindowMs && t <= at);
    expect(last !== undefined && at - last < monitor.flagSpacingUnderMs).toBe(short);
    expect(inWindow.length + 1 > monitor.flagCountAboveIncludingCurrent).toBe(burst);
    expect(server.pointsPerAcceptance).toBe(1);
  });

  it.each([
    { valid: false, confidence: 4999, reason: "local_invalid", points: 0 },
    { valid: true, confidence: 4999, reason: "low_confidence", points: 0 },
    { valid: true, confidence: 5000, reason: "ok", points: 1 },
  ])("valid=$valid and confidence=$confidence → $reason", row => {
    const reason = server.decisionOrder.find(code =>
      code === "local_invalid" ? !row.valid :
      code === "low_confidence" ? row.confidence < server.minConfidenceBpInclusive :
      code === "ok");
    expect(reason).toBe(row.reason);
    expect(reason === "ok" ? server.pointsPerAcceptance : server.pointsPerRejection).toBe(row.points);
  });

  it.each([[-501, true], [-500, false], [500, false], [501, true]] as const)(
    "clock offset %i ms", (offset, flagged) => {
      expect(Math.abs(offset) > server.flagClockDriftMsExclusive).toBe(flagged);
    },
  );
});

describe("private duel v1.0 · outcomes", () => {
  it("starts from ready, runs continuously and resets for an unrated rematch", () => {
    expect(match).toMatchObject({
      prepMs: 15_000, countdownMs: 3_000, durationMs: 60_000,
      requireBothReady: true, preStartFailure: "void", clockContinuesDuringInterruption: true,
      liveResignation: "forfeit", platformIncidentAffectingOutcome: "void",
      winner: "higherAcceptedScore", equalScores: "draw", rematch: "newUnratedPrivateMatch",
      rematchRequiresBothPlayers: true, rematchRequiresFreshCalibration: true,
    });
  });

  it.each([
    { lost: 44_000, bothAbsent: false, outcome: "forfeit" },
    { lost: 49_999, bothAbsent: false, outcome: "forfeit" },
    { lost: 50_000, bothAbsent: false, outcome: "settleByScoreAfterSubmissionReview" },
    { lost: 55_000, bothAbsent: false, outcome: "settleByScoreAfterSubmissionReview" },
    { lost: 44_000, bothAbsent: true, outcome: "void" },
    { lost: 55_000, bothAbsent: true, outcome: "void" },
  ])("loss at $lost, both absent $bothAbsent → $outcome", row => {
    const expiresBeforeBuzzer = row.lost + match.graceMs < match.durationMs;
    const decision = row.bothAbsent ? match.bothAbsentAtFirstGraceExpiryOrEnd
      : expiresBeforeBuzzer ? match.singleAbsenceBeforeEnd : match.graceExpiryAtEnd;
    expect(decision).toBe(row.outcome);
  });
});
