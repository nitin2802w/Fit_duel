import { createCompetitionAdapter } from "../competitionAdapter.js";
import { emptySummary, recordAttempt } from "../formSummary.js";
import { MockMatch, seats, type Ack, type Seat, type Snapshot } from "./mockServer.js";

export type Attempt = "rep" | "shallow" | "weak";
export type Action = Attempt | "ready" | "leave" | "disconnect" | "reconnect" | "top" | "rematch";
export type Score = Pick<Snapshot, "matchId" | "revision" | "state"> & {
  v: 1; type: "score"; seat: Seat; scores: [number, number];
};

function adapter(snapshot: Snapshot) {
  return createCompetitionAdapter({
    matchId: snapshot.matchId, epoch: snapshot.ownEpoch, lastSeq: snapshot.ownLastSeq,
  });
}

export class SimulatedClient {
  private encode;
  private pending: string | null = null;
  connected = true;
  atTop = false;
  summary = emptySummary;
  receipt: Ack | null = null;
  wantsRematch = false;

  constructor(readonly seat: Seat, public view: Snapshot) {
    this.encode = adapter(view);
  }

  // Ignore delayed frames. A gap needs a snapshot, never a guessed total.
  receive(message: Snapshot | Score): "applied" | "ignored" | "sync" {
    if (!this.connected || message.matchId !== this.view.matchId ||
        message.revision <= this.view.revision || this.view.result) return "ignored";
    if (message.type === "score") {
      if (message.revision !== this.view.revision + 1 || message.state !== this.view.state) return "sync";
      const [a, b] = this.view.seats;
      this.view = {
        ...this.view, revision: message.revision,
        seats: [{ ...a, score: message.scores[0] }, { ...b, score: message.scores[1] }],
      };
    } else {
      if (message.ownEpoch !== this.view.ownEpoch || message.ownLastSeq !== this.view.ownLastSeq) {
        this.encode = adapter(message);
        this.pending = null;
        this.receipt = null;
        this.atTop = false;
      }
      this.view = message;
    }
    return "applied";
  }

  attempt(kind: Attempt, now: number) {
    if (!this.connected || !this.atTop || this.pending || this.view.state !== "live" || !this.view.startsAt) return null;
    const valid = kind !== "shallow";
    const reasons = valid ? [] : ["shallow"] as const;
    const elapsed = now - Date.parse(this.view.startsAt);
    // Synthetic return frame using the v1 worked example. No pose data is read.
    const rep = this.encode({
      timestamp: elapsed, roundElapsedMs: elapsed, repCompleted: true, valid, invalidReasons: reasons,
      confidence: kind === "weak" ? 0.42 : 0.925, elbowAngle: valid ? 89.5 : 128, backAngle: 168,
    });
    if (rep) {
      this.pending = rep.eventId;
      this.summary = recordAttempt(this.summary, reasons);
    }
    return rep;
  }

  acknowledge(ack: Ack) {
    if (!this.connected || ack.matchId !== this.view.matchId || ack.eventId !== this.pending) return;
    this.pending = null;
    this.receipt = ack;
    this.view = { ...this.view, ownLastSeq: ack.seq };
  }

  drop() {
    this.connected = false;
    this.atTop = false;
    this.receipt = null;
    this.pending = null;
  }
}

// Single-page loopback transport. Each seat only sees its own snapshot and ack.
// The shared observer view drives the arena clock, including during a double loss.
export class Simulation {
  private next: Simulation | null = null;
  clients: Record<Seat, SimulatedClient>;
  board: Snapshot;

  constructor(private match: MockMatch, now: number) {
    this.board = match.snapshot(1, now);
    this.clients = {
      1: new SimulatedClient(1, match.snapshot(1, now)),
      2: new SimulatedClient(2, match.snapshot(2, now)),
    };
  }

  tick(now: number) {
    this.board = this.match.snapshot(1, now);
    for (const seat of seats) {
      const client = this.clients[seat];
      // A terminal receipt can also be fetched after missing the last broadcast.
      if (this.board.result) client.connected = true;
      if (client.connected && client.view.revision !== this.board.revision) {
        client.receive(this.match.snapshot(seat, now));
      }
    }
  }

  act(seat: Seat, action: Action, now: number, loseAck = false) {
    const client = this.clients[seat];
    const from = client.view;
    this.tick(now);
    const { state } = this.board;
    if (action === "rematch" && state === "final") {
      client.wantsRematch = true;
      return;
    }
    if (action === "reconnect" && !client.connected && state === "live") {
      client.connected = true;
      client.receive(this.match.reconnect(seat, now));
    } else if (!client.connected) return;
    else if (action === "ready" || action === "leave") {
      this.match.command(seat, action, from, now);
    } else if (state === "live") {
      if (action === "disconnect") {
        this.loseConnection(client, now);
      } else if (action === "top") {
        client.atTop = true;
      } else if (action === "rep" || action === "shallow" || action === "weak") {
        const rep = client.attempt(action, now);
        if (!rep) return;
        const ack = this.match.submit(seat, rep, now);
        if (!ack) {
          this.loseConnection(client, now);
        } else {
          if (loseAck) this.loseConnection(client, now);
          else client.acknowledge(ack);
          const { seats: totals } = this.match.snapshot(seat, now);
          const score: Score = {
            v: 1, type: "score", matchId: ack.matchId, revision: ack.revision, state,
            seat, scores: [totals[0].score, totals[1].score],
          };
          for (const i of seats) {
            if (this.clients[i].receive(score) === "sync") this.clients[i].receive(this.match.snapshot(i, now));
          }
        }
      }
    }
    this.tick(now);
  }

  private loseConnection(client: SimulatedClient, now: number) {
    client.drop();
    this.match.disconnect(client.seat, client.view.ownEpoch, now);
  }

  rematch(now: number) {
    if (this.board.state !== "final" || !seats.every(i => this.clients[i].wantsRematch)) return null;
    this.next ??= new Simulation(new MockMatch(now), now);
    return this.next;
  }
}
