import "../icons.js";
import { useEffect, useReducer, useState } from "react";
import { createRoot } from "react-dom/client";
import { match, release } from "../../../rulesets/pushup.v1.json";
import { LocalRoom, seats, type Seat } from "./mockServer.js";
import { Simulation, type Action } from "./simulation.js";
import { Demo } from "./demo.js";
import { Crest } from "./crest.js";
import { Arena } from "./arena.js";

const names = { 1: "Hawk", 2: "Wolf" };
const now = () => Math.floor(performance.timeOrigin + performance.now());

type Round = { game: Simulation; start: number; demo?: Demo };

function Lobby({ play }: { play: (round: Round) => void }) {
  const [room, setRoom] = useState<LocalRoom | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (!room) return;
    const timeout = window.setTimeout(() => setExpired(true), Math.max(0, room.expiresAt - now()));
    return () => window.clearTimeout(timeout);
  }, [room]);

  function create() {
    const fresh = new LocalRoom(now());
    setCode(fresh.code);
    setRoom(fresh);
    setError("");
    setExpired(false);
  }

  function join() {
    if (!room) return;
    const start = now();
    const server = room.join(code, start);
    if (server) play({ start, game: new Simulation(server, start) });
    else if (start >= room.expiresAt) setExpired(true);
    else setError("Check the eight characters in Hawk’s room code.");
  }

  function watch() {
    const start = now();
    const demo = new Demo(start);
    play({ start, game: demo.game, demo });
  }

  return <div className="lobby">
    <div className="versus">
      {seats.map(seat => <div key={seat} className={"team team-" + seat}>
        <Crest seat={seat}/>
        <b>{names[seat]}</b>
        <small>{seat === 1 ? "Host" : room && !expired ? "Waiting to join" : "Challenger"}</small>
      </div>)}
      <strong aria-hidden="true">VS</strong>
    </div>
    <section className="panel setup-card">
      {room && !expired ? <>
        <span className="eyebrow">Hawk’s room</span>
        <h2 className="invite">{room.code}</h2>
        <p>Local code · expires in 10 minutes. Join as Wolf to start the 15-second ready check.</p>
        <form onSubmit={event => { event.preventDefault(); join(); }}>
          <label htmlFor="invite">Wolf’s room code</label>
          <input id="invite" autoFocus autoComplete="off" spellCheck={false} maxLength={8}
            value={code} onChange={event => { setCode(event.target.value); setError(""); }}/>
          {error && <p role="alert">{error}</p>}
          <button className="cta">Join as Wolf</button>
          <button type="button" onClick={() => setRoom(null)}>Cancel room</button>
        </form>
      </> : <>
        <span className="eyebrow">1 vs 1 · Unrated</span>
        <h2>Push-up duel</h2>
        <p>Control both players on this device. The most accepted reps in {match.durationMs / 1000} seconds wins.</p>
        {expired && <p role="alert">Room expired. Create a fresh code to continue.</p>}
        <div className="actions">
          <button className="cta" onClick={create}>Create room</button>
          <button onClick={watch}><svg viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" d="m6 4 14 8-14 8Z"/></svg>Watch demo · 5×</button>
        </div>
      </>}
    </section>
  </div>;
}

function Match({ round, play, exit }: { round: Round; play: (round: Round) => void; exit: () => void }) {
  const { game, demo, start } = round;
  const [, refresh] = useReducer(n => n + 1, 0);
  const finished = !!game.board.result;
  useEffect(() => {
    if (finished) return;
    const id = window.setInterval(() => {
      const time = now();
      if (demo) demo.advance(start + (time - start) * 5);
      else game.tick(time);
      refresh();
    }, 80);
    return () => window.clearInterval(id);
  }, [game, start, demo, finished]);

  function act(seat: Seat, action: Action) {
    if (demo && !finished) return;
    const time = now();
    game.act(seat, action, time);
    const rematch = game.rematch(time);
    if (rematch) {
      // An accelerated demonstration ends ahead of wall time. Anchor its
      // manually controlled rematch to a fresh real-time clock.
      play({ game: rematch, start: time });
    } else refresh();
  }

  return <Arena game={game} names={names} demo={!!demo} act={act} exit={exit}/>;
}

function App() {
  const [round, play] = useState<Round | null>(null);
  return <>
    <header>
      <h1>Duel lab</h1><span className="badge">Local simulation</span>
      <a className="exit" href="/">← Train</a>
    </header>
    {round ? <Match key={round.game.board.matchId} round={round} play={play} exit={() => play(null)}/>
      : <Lobby play={play}/>}
    <footer>Rules v{release} · Simulated reps only · No camera or account · Results stay in this tab</footer>
  </>;
}

createRoot(document.getElementById("lab")!).render(<App/>);
