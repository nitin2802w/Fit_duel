import "../icons.js";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { match, release } from "../../../rulesets/pushup.v1.json";
import { Crest } from "../duel/crest.js";
import { read, restore, ResponseError, write, type Room } from "./api.js";

type Session = Awaited<ReturnType<typeof restore>>;

function Timer({ room }: { room: Room }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    // Display server-relative time even when the two system clocks disagree.
    const left = Date.parse(room.prepareBy ?? room.expiresAt) - Date.parse(room.serverTime);
    const start = performance.now();
    const update = () => setSeconds(Math.max(0, Math.ceil((left - (performance.now() - start)) / 1000)));
    update();
    const timer = window.setInterval(update, 200);
    return () => clearInterval(timer);
  }, [room]);
  return <time>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</time>;
}

function Invite({ code }: { code: string }) {
  const [message, setMessage] = useState("");
  const [hidden, setHidden] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setHidden(true);
      setMessage("Copied. The invite is hidden.");
    } catch {
      setMessage("Select the code and copy it manually.");
    }
  }
  return <>
    <div className="invite-line">
      {hidden ? <>
        <strong aria-label="Code hidden">••••••••</strong>
        <button onClick={() => { setHidden(false); setMessage(""); }}>Show</button>
      </> : <>
        <strong data-invite>{code}</strong>
        <button onClick={copy}>Copy</button>
      </>}
    </div>
    {message && <small role="status">{message}</small>}
  </>;
}

function Lobby() {
  const [session, setSession] = useState<Session | null>(null);
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(true);
  const [issue, setIssue] = useState("");
  const [offline, setOffline] = useState(false);
  const [code, setCode] = useState("");
  const sequence = useRef(0);
  const room = session?.room;
  const open = room?.status === "open";
  const paired = room?.status === "paired";
  const watching = (open || paired) && !busy;

  function failed(error: unknown) {
    if (error instanceof ResponseError && error.code === "NO_SESSION") {
      setSession(null);
      setAnonymous(true);
      setCode("");
      setIssue("");
      return;
    }
    setIssue(error instanceof ResponseError ? error.message :
      "Couldn’t confirm the room. Check the local server and refresh before trying again.");
  }

  async function run(task: () => Promise<Session>) {
    const id = ++sequence.current;
    setBusy(true);
    setIssue("");
    try {
      const next = await task();
      if (id !== sequence.current) return;
      setSession(next);
      setAnonymous(false);
      setOffline(false);
      setCode("");
    } catch (error) {
      if (id === sequence.current) failed(error);
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }

  useEffect(() => {
    const refresh = () => void run(() => restore());
    refresh();
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("fitduel.guest") : null;
    if (channel) channel.onmessage = refresh;
    const resumed = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener("pageshow", resumed);
    return () => {
      sequence.current++;
      channel?.close();
      window.removeEventListener("pageshow", resumed);
    };
  }, []);

  const roomId = room?.roomId;
  useEffect(() => {
    if (!watching || !roomId) return;
    const id = sequence.current;
    let disposed = false;
    let timer: number;
    async function poll() {
      try {
        const update = await read<Room>("rooms/" + roomId);
        if (disposed || id !== sequence.current) return;
        setOffline(false);
        setSession(current => {
          const last = current?.room;
          if (!current || !last || update.roomId !== last.roomId || update.revision < last.revision) return current;
          // A code is only returned on create/rotation. Forget it on the next revision.
          return { ...current, room: { ...update, code: last.revision === update.revision ? last.code : null } };
        });
      } catch (error) {
        if (disposed || id !== sequence.current) return;
        if (error instanceof ResponseError) {
          if (error.code === "NO_SESSION") return failed(error);
          if (error.code === "ROOM_UNAVAILABLE") return void run(() => restore());
        }
        setOffline(true);
      }
      if (!disposed && id === sequence.current) timer = window.setTimeout(poll, 1000);
    }
    timer = window.setTimeout(poll, 900);
    return () => { disposed = true; clearTimeout(timer); };
  }, [watching, roomId]);

  function change(path: string, body?: object) {
    if (!session || busy) return;
    void run(async () => ({ ...session, room: await write<Room>(path, session.me, body) }));
  }

  function leave() {
    if (!session || !room || busy) return;
    void run(async () => {
      await write<void>("rooms/" + room.roomId + (paired ? "/leave" : ""), session.me, undefined,
        paired ? "POST" : "DELETE");
      return { ...session, room: null };
    });
  }

  const title = paired ? "Both players joined" : open ? "Waiting for a player" : room ?
    room.status === "expired" ? "Invite expired" : "Room closed" : session ? "Start a room" : "Play as a guest";

  return <>
    <header>
      <h1>Private rooms</h1><span className="badge">Lobby only</span>
      <a className="exit" href="/">← Train</a>
    </header>
    <div className="lobby">
      <section className="versus" aria-label="Players">
        {([1, 2] as const).map(seat => {
          const player = room?.seats.find(item => item.seat === seat);
          const own = session && (room?.seat ?? 1) === seat;
          const handle = player?.handle ?? (own ? session.me.user.handle : null);
          return <div className={"team team-" + seat + (handle ? "" : " vacant")} key={seat}>
            <Crest seat={seat}/>
            <b>{seat === 1 ? "Host" : "Challenger"}</b>
            <small>{handle ?? (seat === 1 ? "First seat" : "Open seat")}</small>
            {own && <span className="you">You</span>}
          </div>;
        })}
        <strong aria-hidden="true">VS</strong>
      </section>
      <section className="panel setup-card" aria-busy={busy}>
        <span className="eyebrow">Push-ups · Unrated</span>
        <h2 role="status">{busy && !session ? "Checking session…" : title}</h2>
        {issue && <p role="alert">{issue}</p>}
        {offline && <p role="alert">Connection paused. Checking the room again…</p>}
        {(issue || offline) && <button disabled={busy} onClick={() => run(() => restore())}>Refresh room</button>}
        {!session && anonymous && <>
          <p>Use a random guest name to create or join a private room. Your opponent will see that name.</p>
          <small>By continuing you accept guest policy v1 and push-up rules v{release}. Guests expire after 24 hours. Sessions last up to 12 hours with a 30-minute idle limit.</small>
          <button className="cta" disabled={busy} onClick={() => run(() => restore(true))}>Continue as guest</button>
        </>}
        {session && !room && <>
          <p>Get an invite code or enter the one from your host.</p>
          <button className="cta" disabled={busy} onClick={() => change("rooms", {
            rulesetId: session.settings.rulesetId, region: session.settings.region,
          })}>Create room</button>
          <form onSubmit={event => { event.preventDefault(); change("rooms/join", { code }); }}>
            <label htmlFor="code">Join with a code</label>
            <input id="code" value={code} onChange={event => setCode(event.target.value.toUpperCase())}
              placeholder="8 characters" maxLength={8} autoComplete="off" spellCheck={false} required/>
            <button disabled={busy || code.length !== 8}>Join room</button>
          </form>
        </>}
        {room && (open || paired) && <>
          <div className="deadline">{open ? "Invite expires in" : "Preparation ends in"} <Timer room={room}/></div>
          {open ? <>
            {room.code ? <Invite key={room.revision} code={room.code}/> :
              <p>Codes stay hidden after refresh. Generate a new one if needed.</p>}
            <small>Use a different browser profile on this computer to join. A new code replaces the old one.</small>
            <button disabled={busy || offline} onClick={() => change("rooms/" + room.roomId + "/rotate")}>New code</button>
          </> : <p>Both guest sessions share this lobby. Seats release when preparation ends. Live play is still disabled.</p>}
          <button disabled={busy} onClick={leave}>{open ? "Cancel room" : "Leave lobby"}</button>
        </>}
        {room && !open && !paired && <>
          <p>{room.reason === "timeout" ? "The preparation window ended. Both seats are free." :
            room.reason === "session_ended" ? "A guest session ended. Both seats are free." :
            "This invite is no longer active. You can create or join another room."}</p>
          <button className="cta" disabled={busy} onClick={() => run(() => restore())}>Back to rooms</button>
        </>}
      </section>
    </div>
    <footer>Two guest sessions · {match.prepMs / 1000}s preparation · No camera or scoring</footer>
  </>;
}

createRoot(document.getElementById("rooms-app")!).render(<Lobby/>);
