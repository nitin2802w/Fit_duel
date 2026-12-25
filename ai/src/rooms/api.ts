import { version } from "../../../rulesets/pushup.v1.json";

export interface Identity {
  user: { handle: string };
  csrfToken: string;
  capabilities: string[];
}

export interface Settings {
  rulesetId: string;
  rulesetVersion: number;
  region: string;
  privateLobby: boolean;
}

export interface Room {
  roomId: string;
  revision: number;
  status: "open" | "paired" | "expired" | "closed";
  seat: number;
  seats: { seat: number; handle: string }[];
  code: string | null;
  expiresAt: string;
  prepareBy: string | null;
  serverTime: string;
  reason: string | null;
}

export class ResponseError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function read<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/v1/" + path, {
    ...init, signal: AbortSignal.timeout(6000), credentials: "same-origin", cache: "no-store",
  });
  if (!response.ok) {
    const error = await response.json();
    throw new ResponseError(error.code, error.message);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export function write<T>(path: string, me: Identity | null, body?: object, method = "POST") {
  return read<T>(path, {
    method,
    headers: {
      ...(me && { "X-CSRF-Token": me.csrfToken }),
      ...(method === "POST" && { "Idempotency-Key": crypto.randomUUID() }),
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

export async function restore(startGuest = false) {
  const settings = await read<Settings>("status");
  if (!settings.privateLobby || settings.rulesetVersion !== version) {
    throw new ResponseError("DISABLED", "Rooms are unavailable on this build. You can still train.");
  }
  if (startGuest) {
    await write<Identity>("auth/guest", null, { policyVersion: "guest-v1", rulesetVersion: version, accepted: true });
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel("fitduel.guest");
      channel.postMessage("changed");
      channel.close();
    }
  }
  const me = await read<Identity>("me");
  if (!me.capabilities.includes("privateLobby")) {
    throw new ResponseError("DISABLED", "Private rooms are unavailable for this session.");
  }
  const activity = await read<{ kind: string; id: string | null }>("activity");
  const room = activity.kind === "room" ? await read<Room>("rooms/" + activity.id)
    : activity.kind === "match" ? await read<Room>("matches/" + activity.id + "/room") : null;
  return { me, settings, room };
}
