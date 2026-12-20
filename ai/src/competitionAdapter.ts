import { server } from "../../rulesets/pushup.v1.json";
import { roundDurationMs } from "./rules.js";
import type { RepEvent } from "./types.js";

export interface CompetitionAdapterOptions {
  matchId: string;
  epoch: number;
  /** Last sequence from the player's authoritative snapshot, zero for a new match. */
  lastSeq?: number;
  /** Supply deterministic UUIDs for tests and replay. */
  createEventId?: () => string;
}

/** The only fields permitted in a v1 rep submission. */
export type CompetitionRepMessage = Readonly<{
  v: 1;
  type: "rep";
  matchId: string;
  epoch: number;
  eventId: string;
  seq: number;
  elapsedMs: number;
  valid: boolean;
  confidenceBp: number;
  bottomCd: number;
  backCd: number;
}>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function inRange(value: number, max: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= max;
}

// Compare against the half-unit boundary in the original units. Multiplying
// first can put a decimal tie such as 1.005 degrees just below 100.5.
function halfUp(value: number, scale: number): number {
  const units = Math.floor(value * scale);
  return units + Number(value >= (units + 0.5) / scale);
}

/**
 * Create one adapter per player and match connection. Recreate it from the
 * server snapshot on reconnect. Retry an existing message unchanged.
 * This only converts local completions, without opening a socket or queuing data.
 */
export function createCompetitionAdapter({
  matchId,
  epoch,
  lastSeq = server.firstSequence - 1,
  createEventId = () => crypto.randomUUID(),
}: CompetitionAdapterOptions): (event: RepEvent) => CompetitionRepMessage | null {
  const { protocol, type, confidenceScale, angleScale } = server.wire;
  if (protocol !== 1 || type !== "rep") throw new Error("Unsupported competition protocol.");
  if (typeof matchId !== "string" || !uuid.test(matchId)) throw new TypeError("Invalid match UUID.");
  if (!Number.isInteger(epoch) || !inRange(epoch, 2_147_483_647)) throw new RangeError("Invalid epoch.");
  if (!Number.isSafeInteger(lastSeq) || lastSeq < server.firstSequence - 1) {
    throw new RangeError("Invalid last sequence.");
  }

  let sequence = lastSeq;
  const issuedIds = new Set<string>();
  const messages = new WeakMap<RepEvent, CompetitionRepMessage>();

  return event => {
    const existing = messages.get(event);
    if (existing) return existing;
    if (event?.repCompleted !== true) return null;

    const { roundElapsedMs, valid, confidence, elbowAngle, backAngle } = event;
    // Only competition events carry a capture time relative to synchronized GO.
    if (roundElapsedMs === undefined || !Number.isFinite(roundElapsedMs) ||
        roundElapsedMs < 0 || roundElapsedMs >= roundDurationMs) return null;
    if (backAngle === null || typeof valid !== "boolean" || !inRange(confidence, 1) ||
        !inRange(elbowAngle, 180) || !inRange(backAngle, 180)) return null;

    if (sequence === Number.MAX_SAFE_INTEGER) throw new RangeError("Sequence exhausted.");
    const eventId = createEventId();
    if (typeof eventId !== "string" || !uuid.test(eventId) || issuedIds.has(eventId.toLowerCase())) {
      throw new Error("Expected a fresh event UUID.");
    }

    // Construct the payload explicitly. Never forward the full local event.
    const message: CompetitionRepMessage = Object.freeze({
      v: protocol,
      type,
      matchId,
      epoch,
      eventId,
      seq: sequence + 1,
      elapsedMs: Math.floor(roundElapsedMs),
      valid,
      confidenceBp: halfUp(confidence, confidenceScale),
      bottomCd: halfUp(elbowAngle, angleScale),
      backCd: halfUp(backAngle, angleScale),
    });
    sequence = message.seq;
    issuedIds.add(eventId.toLowerCase());
    messages.set(event, message);
    return message;
  };
}
