import { useState } from "react";
import { match } from "../../../rulesets/pushup.v1.json";
import { other, seats, type Seat, type Snapshot } from "./mockServer.js";
import type { Action, Simulation } from "./simulation.js";
import { Crest } from "./crest.js";

interface Props {
  game: Simulation;
  names: Record<Seat, string>;
  demo: boolean;
  act: (seat: Seat, action: Action) => void;
  exit: () => void;
}

const reasonText = {
  score: "Time’s up. Only accepted reps count.",
  timeout: "Both players needed to be ready within 15 seconds.",
  cancelled: "A player left before the start.",
  resigned: "A player resigned during play.",
  disconnect: "The ten-second reconnect window expired.",
  both_offline: "Both players lost connection.",
};
const feedback = { ok: "+1 accepted", local_invalid: "Too shallow · no point", low_confidence: "Low confidence · no point" };
const outcomes = { win: "Winner", loss: "Defeat", draw: "Draw", void: "No contest" };

function seconds(until: string, view: Snapshot) {
  return Math.max(0, Math.ceil((Date.parse(until) - Date.parse(view.serverTime)) / 1000));
}

function phaseLabel({ game, names }: Props) {
  const view = game.board;
  const result = view.result;
  if (result) {
    if (result.outcome === "void") return "Match void";
    if (result.outcome === "draw") return "Draw";
    return names[result.outcome === "win" ? 1 : 2] + " wins";
  }
  if (view.state === "preparing") return "Ready check";
  if (view.state === "countdown") return "Get set";
  if (view.state === "settling") return "Reviewing scores";
  return "Live";
}

function Player({ game, names, demo, act, seat }: Props & { seat: Seat }) {
  const client = game.clients[seat];
  const { view, receipt, connected, summary, atTop } = client;
  const { state, result } = view;
  const info = view.seats[seat - 1]!;
  const resume = game.board.seats[seat - 1]!.resumeBy;
  const [confirm, setConfirm] = useState(false);
  const send = (action: Action) => {
    setConfirm(false);
    act(seat, action);
  };
  const live = state === "live";
  const status = result ? outcomes[result.outcome] :
    !connected ? "Offline · last score" :
    state === "preparing" ? info.ready ? "Ready" : "Waiting" :
    state === "countdown" ? "Ready" :
    state === "settling" ? "Checking" :
    !atTop ? view.ownEpoch > 1 ? "Recalibration needed" : "Find top position" :
    receipt ? feedback[receipt.reason] : "At the top";
  const end = game.board.endsAt;
  const beforeEnd = resume && end && Date.parse(resume) < Date.parse(end);

  return <section className={"player team-" + seat} aria-label={names[seat]}>
    <div className="player-head">
      <Crest seat={seat}/>
      <div><small>Player {seat}</small><h2>{names[seat]}</h2></div>
    </div>
    <div className="points">
      <strong key={info.score} data-score={seat}>{info.score}</strong> reps
    </div>
    <div role="status" className={connected ? "status" : "status warn"}>{status}</div>
    {result ? <>
      <div className="summary">
        <span>{summary.completed} attempts · {summary.completed - info.score} unscored</span>
        <span>{summary.formAccuracy === null ? "No form data" :
          Math.round(summary.formAccuracy * 100) + "% form accuracy"}</span>
      </div>
      {state === "final" && <button className="cta" disabled={client.wantsRematch}
        onClick={() => send("rematch")}>{client.wantsRematch ? "Waiting for " + names[other(seat)] : "Rematch"}</button>}
    </> : demo ? <p>{connected ? "Simulated player" : "Restoring score…"}</p> :
      !connected ? <>
        <button className="cta" disabled={game.board.state !== "live"} onClick={() => send("reconnect")}>Reconnect</button>
        {resume && end && <p>{beforeEnd ? "Forfeit in " : "Buzzer in "}
          {seconds(beforeEnd ? resume : end, game.board)}s</p>}
      </> : <>
        {state === "preparing" && <button className="cta" disabled={info.ready}
          onClick={() => send("ready")}>{info.ready ? "Ready ✓" : "Ready up"}</button>}
        {state === "countdown" && <p>Wait for GO</p>}
        {live && (!atTop ?
          <button className="cta" onClick={() => send("top")}>{view.ownEpoch > 1 ? "Recalibrate" : "Hold top"}</button> :
          <>
            <button className="cta" onClick={() => send("rep")}>+ Add rep</button>
            <div className="split">
              <button onClick={() => send("shallow")}>Shallow</button>
              <button onClick={() => send("weak")}>Weak signal</button>
            </div>
          </>)}
        {state !== "settling" && <div className="split connections">
          {live && <button onClick={() => send("disconnect")}>Disconnect</button>}
          {confirm && live ? <>
            <button className="warn" onClick={() => send("leave")}>Confirm resign</button>
            <button onClick={() => setConfirm(false)}>Keep playing</button>
          </> : <button onClick={() => live ? setConfirm(true) : send("leave")}>{live ? "Resign" : "Cancel"}</button>}
        </div>}
      </>}
  </section>;
}

export function Arena(props: Props) {
  const { game, demo, exit } = props;
  const view = game.board;
  const { state, result } = view;
  const remaining = state === "preparing" ? seconds(view.prepareBy, view) :
    state === "countdown" ? seconds(view.startsAt!, view) :
    state === "live" ? seconds(view.endsAt!, view) : 0;
  const clock = state === "countdown" ? String(remaining) :
    [Math.floor(remaining / 60), remaining % 60].map(n => String(n).padStart(2, "0")).join(":");
  const disconnected = seats.some(i => !game.clients[i].connected);
  const needsTop = seats.some(i => !game.clients[i].atTop);
  const cue = result ? reasonText[result.reason] :
    state === "preparing" ? "Ready up both players to start the countdown." :
    state === "countdown" ? "Start at the top after GO." :
    state === "settling" ? "Time’s up. No more reps." :
    disconnected ? "The clock keeps running. Reconnect to restore the score." :
    needsTop ? "Simulate a high plank for each player to enable reps." :
    "Add reps for either player. Shallow reps and weak signals score zero.";

  return <div className="match" data-phase={state}>
    <section className="scoreboard">
      <div className="match-bar">
        <strong>{demo ? "Demo · 5×" : "Push-ups · Unrated"}</strong>
        <button onClick={exit}>{result ? "New room" : demo ? "Stop demo" : "Exit lab match"}</button>
      </div>
      <div className="clock" role="status">
        <b>{phaseLabel(props)}</b>
        {!result && <time aria-live="off">{state === "live" && remaining === match.durationMs / 1000 ? "GO" : clock}</time>}
      </div>
      <p>{cue}</p>
      {state === "live" && <progress max={match.durationMs} aria-label="Time remaining"
        value={Date.parse(view.endsAt!) - Date.parse(view.serverTime)}/>}
    </section>
    <div className="players">
      {seats.map(seat => <Player key={seat} {...props} seat={seat}/>)}
    </div>
    {result && <div className="receipt">Both players received result <code>{result.resultId.slice(0, 8)}</code>
      {state === "final" && " · Both must agree to a rematch."}</div>}
  </div>;
}
