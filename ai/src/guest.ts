/// <reference types="vite/client" />
import { version } from "../../rulesets/pushup.v1.json";

type Identity = {
  user: { id: string; handle: string };
  csrfToken: string;
  sessionExpiresAt: string;
  idleExpiresAt: string;
};
type Activity = { kind: "idle" | "room" | "ticket" | "match" };
const activityLabels = { idle: "No active duel", room: "Private room", ticket: "In queue", match: "Preparing duel" };
const el = (id: string) => document.getElementById(id)!;

function mountGuest() {
  const rooms = el("rooms");
  rooms.hidden = false;
  rooms.onclick = () => window.location.assign("/rooms.html");
  const toggle = el("guest-toggle");
  const action = el("guest-action") as HTMLButtonElement;
  const message = el("guest-message");
  let identity: Identity | null = null;
  let busy = false;
  let retry = false;
  let nextTouch = 0;
  let expiryTimer: number | undefined;
  let requestKey: string | undefined;
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("fitduel.guest") : null;

  function remember(me: Identity | null) {
    identity = me;
    clearTimeout(expiryTimer);
    if (!me) return;
    // An older session may have only a few seconds left when the tab regains focus.
    const deadline = Date.parse(me.idleExpiresAt);
    nextTouch = Math.min(Date.now() + 60000, deadline - 60000);
    // Only real input extends idle time. Passive checks, including this one, never do.
    expiryTimer = window.setTimeout(() => void run("restore"), Math.max(10000, deadline - Date.now() + 500));
  }

  function display(me: Identity | null, activity?: Activity) {
    remember(me);
    retry = false;
    const handle = me?.user.handle;
    toggle.hidden = false;
    toggle.dataset.active = String(!!me);
    toggle.title = handle ? "Guest session · " + handle : "Play as a guest";
    toggle.setAttribute("aria-label", toggle.title);
    el("guest-label").textContent = handle ?? "Guest";
    el("guest-title").textContent = handle ?? "Play as a guest";
    el("guest-info").hidden = !me;
    el("guest-policy").hidden = !!me;
    action.textContent = me ? "Sign out" : "Continue as guest";
    message.textContent = "";
    if (!me) return;
    el("guest-activity").textContent = activity ? activityLabels[activity.kind] : "Unavailable";
    el("guest-expiry").textContent = new Date(me.sessionExpiresAt).toLocaleString(undefined, {
      day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
    });
  }

  async function api(path: string, init?: RequestInit) {
    return fetch("/api/v1/" + path, {
      ...init, cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(8000),
    });
  }

  async function run(operation: "restore" | "create" | "logout" | "touch") {
    if (busy) return;
    busy = action.disabled = true;
    try {
      const prior = identity;
      if (operation === "create") {
        requestKey ??= crypto.randomUUID();
        const created = await api("auth/guest", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": requestKey },
          body: JSON.stringify({ policyVersion: "guest-v1", rulesetVersion: version, accepted: true }),
        });
        if (!created.ok) {
          if (created.status === 429) {
            message.textContent = "Too many attempts. Try again in a minute.";
            return;
          }
          if (created.status !== 409) throw new Error();
        }
      } else if (operation !== "restore" && prior) {
        const result = await api("auth/" + operation, {
          method: "POST", headers: { "X-CSRF-Token": prior.csrfToken },
        });
        if (operation === "logout" && (result.ok || result.status === 401)) {
          display(null);
          message.textContent = "Signed out. Your solo history is still on this device.";
          channel?.postMessage("changed");
          return;
        }
        if (operation === "touch" && result.ok) {
          remember(await result.json());
          return;
        }
        if (!result.ok && result.status !== 401 && result.status !== 403) throw new Error();
      }
      const response = await api("me");
      if (response.status === 401) {
        display(null);
        if (operation === "create") {
          message.textContent = "Couldn’t restore your guest session. Allow cookies and refresh the page.";
        } else if (prior) {
          message.textContent = "Your session ended. You can start a new one.";
        }
        return;
      }
      if (!response.ok) throw new Error();
      const me: Identity = await response.json();
      const activity = await api("activity");
      if (activity.status === 401) {
        display(null);
        return;
      }
      display(me, activity.ok ? await activity.json() as Activity : undefined);
      requestKey = undefined;
      if (operation === "create") channel?.postMessage("changed");
      if (operation === "logout") message.textContent = "Session changed. Check the name before signing out.";
    } catch {
      retry = true;
      toggle.hidden = false;
      toggle.setAttribute("aria-label", "Check guest session");
      action.textContent = "Check session";
      message.textContent = "Can’t confirm your session. Retry or keep training locally.";
    } finally {
      busy = action.disabled = false;
    }
  }

  action.onclick = () => void run(retry ? "restore" : identity ? "logout" : "create");
  if (channel) channel.onmessage = () => void run("restore");
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void run("restore");
  });
  function interacted(event: Event) {
    if (!event.isTrusted || !identity || busy || retry || Date.now() < nextTouch) return;
    if (event.target instanceof Element && event.target.closest("#guest-action")) return;
    void run("touch");
  }
  document.addEventListener("click", interacted);
  document.addEventListener("keydown", interacted);
  void run("restore");
}

// The standalone Vite trainer remains usable without an API or any guest requests.
if (import.meta.env.PROD) mountGuest();
