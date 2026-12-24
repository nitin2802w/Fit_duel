import { match, server } from "../../../rulesets/pushup.v1.json";
import type { CompetitionRepMessage } from "../competitionAdapter.js";

export type Seat = 1 | 2;
export const seats = [1, 2] as const;
export const other = (seat: Seat): Seat => seat === 1 ? 2 : 1;
type Phase = "preparing" | "countdown" | "live" | "settling" | "final" | "void";
type Cause = "score" | "resigned" | "disconnect" | "both_offline" | "timeout" | "cancelled";
type Reason = "ok" | "local_invalid" | "low_confidence";

export interface Ack {
  v: 1;
  type: "ack";
  matchId: string;
  eventId: string;
  seq: number;
  accepted: boolean;
  reason: Reason;
  score: number;
  revision: number;
}

export interface Final {
  v: 1;
  type: "final";
  matchId: string;
  resultId: string;
  scores: [number, number];
  outcome: "win" | "loss" | "draw" | "void";
  reason: Cause;
  ownDelta: null;
}

interface SeatView {
  seat: Seat;
  score: number;
  ready: boolean;
  resumeBy: string | null;
}

export interface Snapshot {
  v: 1;
  type: "snapshot";
  matchId: string;
  revision: number;
  state: Phase;
  serverTime: string;
  prepareBy: string;
  startsAt: string | null;
  endsAt: string | null;
  seats: [SeatView, SeatView];
  ownEpoch: number;
  ownLastSeq: number;
  result: Final | null;
}

export class LocalRoom {
  readonly code = Array.from(crypto.getRandomValues(new Uint8Array(8)),
    byte => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[byte % 32]).join("");
  readonly expiresAt: number;
  private used = false;

  constructor(now: number) {
    this.expiresAt = now + 600_000;
  }

  join(code: string, now: number): MockMatch | null {
    if (this.used || now >= this.expiresAt || code.trim().toUpperCase() !== this.code) return null;
    this.used = true;
    return new MockMatch(now);
  }
}

function player() {
  return {
    ready: false, epoch: 1, lastSeq: 0, score: 0, expiry: Infinity,
    receipts: new Map<string, { rep: CompetitionRepMessage; ack: Ack }>(),
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const wireKeys = server.wire.fields as (keyof CompetitionRepMessage)[];
const eventId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const bounded = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max;

function validMessage(rep: CompetitionRepMessage) {
  return Object.keys(rep).length === wireKeys.length && wireKeys.every(key => Object.hasOwnProperty.call(rep, key)) &&
    rep.v === 1 && rep.type === "rep" && typeof rep.eventId === "string" && eventId.test(rep.eventId) &&
    typeof rep.valid === "boolean" && bounded(rep.confidenceBp, server.wire.confidenceScale) &&
    bounded(rep.bottomCd, 180 * server.wire.angleScale) && bounded(rep.backCd, 180 * server.wire.angleScale);
}

// In-memory authority for one simulated match. Only the local transport supplies
// receipt time. Players send commands, never a score, clock or result.
export class MockMatch {
  readonly id: string;
  private readonly prepareBy: number;
  private readonly players = { 1: player(), 2: player() };
  private phase: Phase = "preparing";
  private revision = 1;
  private now: number;
  private start = Infinity;
  private end = Infinity;
  private result: { reason: Cause; winner: Seat | null } | null = null;

  constructor(now: number, id: string = crypto.randomUUID()) {
    this.id = id;
    this.now = now;
    this.prepareBy = now + match.prepMs;
  }

  private transition(state: Phase) {
    this.phase = state;
    this.revision++;
  }

  private finish(reason: Cause, winner: Seat | null = null) {
    this.result = { reason, winner };
    this.transition(winner || reason === "score" ? "final" : "void");
  }

  // Apply all elapsed transitions in deadline order, even after a suspended tab.
  advance(now: number) {
    this.now = Math.max(this.now, now);
    if (this.phase === "preparing" && this.now >= this.prepareBy) this.finish("timeout");
    if (this.phase === "countdown" && this.now >= this.start) this.transition("live");
    if (this.phase === "live") {
      const first = Math.min(this.players[1].expiry, this.players[2].expiry);
      if (this.now < Math.min(this.end, first)) return;
      if (seats.every(i => this.players[i].expiry !== Infinity)) this.finish("both_offline");
      else if (first < this.end) this.finish("disconnect", this.players[1].expiry === first ? 2 : 1);
      else this.transition("settling");
    }
    if (this.phase === "settling" && this.now > this.end + server.submissionGrace.durationMsInclusive) {
      const margin = this.players[1].score - this.players[2].score;
      this.finish("score", margin === 0 ? null : margin > 0 ? 1 : 2);
    }
  }

  snapshot(seat: Seat, now: number): Snapshot {
    this.advance(now);
    const view = (i: Seat): SeatView => {
      const { score, ready, expiry } = this.players[i];
      return { seat: i, score, ready, resumeBy: expiry === Infinity ? null : iso(expiry) };
    };
    const { epoch, lastSeq } = this.players[seat];
    const result = this.result;
    return {
      v: 1, type: "snapshot", matchId: this.id, revision: this.revision, state: this.phase,
      serverTime: iso(this.now), prepareBy: iso(this.prepareBy),
      startsAt: this.start === Infinity ? null : iso(this.start),
      endsAt: this.end === Infinity ? null : iso(this.end),
      seats: [view(1), view(2)], ownEpoch: epoch, ownLastSeq: lastSeq,
      result: result && {
        v: 1, type: "final", matchId: this.id, resultId: this.id,
        scores: [this.players[1].score, this.players[2].score], reason: result.reason,
        outcome: this.phase === "void" ? "void" : !result.winner ? "draw" :
          result.winner === seat ? "win" : "loss",
        ownDelta: null,
      },
    };
  }

  command(seat: Seat, action: "ready" | "leave", from: Snapshot, now: number) {
    this.advance(now);
    const actor = this.players[seat];
    if (from.matchId !== this.id || from.revision !== this.revision ||
        from.ownEpoch !== actor.epoch || actor.expiry !== Infinity) return;
    if (action === "leave") {
      if (this.phase === "preparing" || this.phase === "countdown") this.finish("cancelled");
      else if (this.phase === "live") this.finish("resigned", other(seat));
    } else if (this.phase === "preparing" && !actor.ready) {
      actor.ready = true;
      this.revision++;
      if (this.players[other(seat)].ready) {
        this.start = this.now + match.countdownMs;
        this.end = this.start + match.durationMs;
        this.transition("countdown");
      }
    }
  }

  disconnect(seat: Seat, epoch: number, now: number) {
    this.advance(now);
    const actor = this.players[seat];
    if (actor.epoch !== epoch || actor.expiry !== Infinity) return;
    if (this.phase === "live") {
      actor.expiry = this.now + match.graceMs;
      this.revision++;
    } else if (this.phase === "preparing" || this.phase === "countdown") {
      this.finish("cancelled");
    }
  }

  reconnect(seat: Seat, now: number): Snapshot {
    this.advance(now);
    const actor = this.players[seat];
    if (this.phase === "live" && actor.expiry !== Infinity) {
      actor.expiry = Infinity;
      actor.epoch++;
      this.revision++;
    }
    return this.snapshot(seat, now);
  }

  submit(seat: Seat, rep: CompetitionRepMessage, now: number): Ack | null {
    this.advance(now);
    const actor = this.players[seat];
    if (rep.matchId !== this.id || rep.epoch !== actor.epoch || actor.expiry !== Infinity) return null;
    if (!validMessage(rep)) return null;
    const key = rep.eventId.toLowerCase();
    const receipt = actor.receipts.get(key);
    if (receipt) return wireKeys.every(field => receipt.rep[field] === rep[field]) ? receipt.ack : null;
    // No independent delivery evidence in this transport. Never award a late
    // point on the basis of a client timestamp alone (I-07).
    if (this.phase !== "live" || rep.seq !== actor.lastSeq + 1 ||
        !Number.isInteger(rep.elapsedMs) || rep.elapsedMs < 0 || rep.elapsedMs > this.now - this.start) return null;
    const reason = !rep.valid ? "local_invalid" :
      rep.confidenceBp < server.minConfidenceBpInclusive ? "low_confidence" : "ok";
    actor.lastSeq = rep.seq;
    const accepted = reason === "ok";
    if (accepted) actor.score += server.pointsPerAcceptance;
    const ack: Ack = Object.freeze({
      v: 1, type: "ack", matchId: this.id, eventId: rep.eventId, seq: rep.seq,
      accepted, reason, score: actor.score, revision: ++this.revision,
    });
    actor.receipts.set(key, { rep: { ...rep }, ack });
    return ack;
  }
}
