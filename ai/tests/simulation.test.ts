import { describe, expect, it } from "vitest";
import { MockMatch, seats, type Seat } from "../src/duel/mockServer";
import { Simulation, SimulatedClient, type Score } from "../src/duel/simulation";
import { Demo } from "../src/duel/demo";

const start = Date.parse("2026-12-17T12:00:00.000Z");
function live() {
  const prep = start - 3000;
  const game = new Simulation(new MockMatch(prep), prep);
  for (const i of seats) game.act(i, "ready", prep);
  game.tick(start);
  return game;
}

describe("FD-06 simulated clients", () => {
  it("replays the v1 p.31 receipt example, loses ack 7 and recovers 6–5 at epoch 3", () => {
    const game = live();
    const a = game.clients[1], b = game.clients[2];
    game.act(1, "disconnect", start);
    game.act(1, "reconnect", start + 1);
    for (const i of seats) game.act(i, "top", start + 2);
    for (let n = 1; n <= 5; n++) {
      game.act(1, "rep", start + n * 1600);
      game.act(2, "rep", start + n * 1600);
    }
    game.act(1, "shallow", start + 10000);
    expect(a.receipt).toMatchObject({ seq: 6, score: 5, reason: "local_invalid" });
    expect(b.receipt).toMatchObject({ seq: 5, score: 5, reason: "ok" });
    expect(b.summary.shallow).toBe(0);
    const previous = a.view;
    const example = new SimulatedClient(1, previous);
    example.atTop = true;
    expect(example.attempt("rep", start + 12420)).toMatchObject({
      v: 1, type: "rep", epoch: 2, seq: 7, elapsedMs: 12420, valid: true,
      confidenceBp: 9250, bottomCd: 8950, backCd: 16800,
    });
    game.act(1, "rep", start + 12420, true);
    expect(a.connected).toBe(false);
    expect(a.view.seats[0].score).toBe(5);
    expect(b.view.seats[0].score).toBe(6);
    game.act(1, "rep", start + 14000);
    game.act(1, "reconnect", start + 16000);
    expect(a.view).toMatchObject({
      ownEpoch: 3, ownLastSeq: 7, serverTime: "2026-12-17T12:00:16.000Z",
      seats: [{ seat: 1, score: 6 }, { seat: 2, score: 5 }],
    });
    expect(a.receive(previous)).toBe("ignored");
    expect(a.view.seats).toEqual(b.view.seats);
    expect(a.view.seats).not.toBe(b.view.seats);
    game.act(1, "rep", start + 17000);
    expect(a.view.ownLastSeq).toBe(7);
    game.act(1, "top", start + 18000);
    game.act(1, "rep", start + 19000);
    expect(a.receipt).toMatchObject({ score: 7, seq: 8, reason: "ok" });
    expect(b.view.seats[0].score).toBe(7);
    expect(a.summary.completed).toBe(8);
  });

  it("detects revision gaps and ignores stale, foreign and repeated totals", () => {
    const game = live();
    const a = game.clients[1];
    const delta: Score = {
      v: 1, type: "score", seat: 1, state: "live", matchId: a.view.matchId,
      revision: a.view.revision + 2, scores: [9, 9],
    };
    expect(a.receive(delta)).toBe("sync");
    expect(a.receive({ ...delta, revision: a.view.revision })).toBe("ignored");
    expect(a.receive({ ...delta, matchId: crypto.randomUUID() })).toBe("ignored");
    expect(a.view.seats[0].score).toBe(0);
  });

  it.each(seats)("requires a fresh top and keeps client %i feedback local", (i: Seat) => {
    const game = live();
    game.act(i, "rep", start);
    expect(game.clients[i].summary.completed).toBe(0);
    game.act(i, "top", start);
    game.act(i, "weak", start + 100);
    expect(game.clients[i].receipt).toMatchObject({ reason: "low_confidence", score: 0 });
    game.act(i, "rep", start + 2000);
    const stale = game.clients[i].view;
    game.act(i, "rep", start + 60_000);
    game.tick(start + 60_301);
    expect(game.clients[i].view.result?.outcome).toBe("win");
    expect(game.clients[i].receive(stale)).toBe("ignored");
    expect(game.clients[1].view.result?.scores).toEqual(game.clients[2].view.result?.scores);
    expect(game.clients[1].view.result?.resultId).toBe(game.clients[2].view.result?.resultId);
  });

  it("fetches the same void for two lost clients and never auto-rematches", () => {
    const game = live();
    for (const i of seats) game.act(i, "disconnect", start + 500);
    game.tick(start + 10500);
    for (const i of seats) {
      expect(game.clients[i].view.result?.outcome).toBe("void");
      game.act(i, "rematch", start + 12000);
    }
    expect(game.rematch(start + 12000)).toBeNull();
  });

  it("requires both consents and resets both clients, scores, calibration and identity", () => {
    const game = live();
    game.act(2, "top", start);
    game.act(2, "rep", start + 500);
    game.act(1, "leave", start + 1000);
    game.act(2, "rematch", start + 2000);
    expect(game.rematch(start + 2000)).toBeNull();
    game.act(1, "rematch", start + 3000);
    const fresh = game.rematch(start + 3000)!;
    expect(game.rematch(start + 3001)).toBe(fresh);
    expect(fresh.board.matchId).not.toBe(game.board.matchId);
    expect(fresh.board.state).toBe("preparing");
    for (const i of seats) {
      expect(fresh.clients[i]).toMatchObject({
        atTop: false, wantsRematch: false, summary: { completed: 0 },
        view: { ownEpoch: 1, ownLastSeq: 0, result: null },
      });
    }
  });

  it("plays the same demo through lost receipt recovery even with skipped frames", () => {
    const demo = new Demo(start);
    demo.advance(start + 25000);
    expect(demo.game.clients[1].connected).toBe(false);
    demo.advance(start + 31000);
    expect(demo.game.clients[1].view.ownEpoch).toBe(2);
    demo.advance(start + 70_000);
    const fast = new Demo(start);
    fast.advance(start + 70_000);
    for (const sim of [demo, fast]) {
      expect(sim.game.clients[1].view.result).toMatchObject({ scores: [10, 8], outcome: "win" });
      expect(sim.game.clients[2].view.result).toMatchObject({ scores: [10, 8], outcome: "loss" });
    }
  });
});
