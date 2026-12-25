"""FD-07 contract and concurrency tests. Never run against the local database."""

import json
import re
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID, uuid4

from guest_checks import GUEST, call
from verify import TestStack, require, wait_for


class Guest:
    def __init__(self, stack: TestStack):
        self.stack = stack
        data, header, _ = call(stack, "/auth/guest", 201, body=GUEST, key=str(uuid4()))
        self.cookie = header.split(";")[0]
        self.csrf = data["csrfToken"]
        self.uid = UUID(data["user"]["id"])
        self.handle = data["user"]["handle"]

    def get(self, route: str, status: int = 200) -> dict:
        return call(self.stack, route, status, cookie=self.cookie)[0]

    def write(self, route: str, status: int | tuple[int, ...], body: dict | None = None,
              key: str | None = None, method: str = "POST") -> dict:
        return call(self.stack, route, status, cookie=self.cookie, csrf=self.csrf, method=method,
                    key=key or str(uuid4()), body=body)[0]

    def join(self, code: str, status: int | tuple[int, ...] = 201, key: str | None = None) -> dict:
        return self.write("/rooms/join", status, {"code": code}, key)

    def idle(self) -> bool:
        return self.get("/activity") == {"kind": "idle", "id": None}


def room_checks(stack: TestStack) -> None:
    require(stack.sql("SELECT current_database()") == "fitduel_test", "Expected disposable DB")
    status = json.loads(stack.read("/api/v1/status")[1])
    require(status["privateLobby"] and not status["multiplayer"], "Wrong capability")
    body = {key: status[key] for key in ("rulesetId", "region")}
    host, b, c = (Guest(stack) for _ in range(3))
    call(stack, "/rooms", 401, body=body, key=str(uuid4()), method="POST")
    call(stack, "/rooms", 403, body=body, key=str(uuid4()), cookie=host.cookie, csrf=b.csrf, method="POST")
    call(stack, "/rooms", 422, body=body, cookie=host.cookie, csrf=host.csrf, method="POST")
    host.write("/rooms", 422, {**body, "userId": str(c.uid)})
    host.write("/rooms", 409, {**body, "region": "unknown"})
    create_key = str(uuid4())
    room = host.write("/rooms", 201, body, create_key)
    rid = UUID(room["roomId"])
    route = f"/rooms/{rid}"
    old = room["code"]
    require(bool(re.fullmatch("[A-HJ-NP-Z2-9]{8}", old)), "Ambiguous or invalid room code")
    require(host.get("/activity") == {"kind": "room", "id": str(rid)} and c.idle(), "Wrong host activity")
    require(host.get(route)["code"] is None, "Guest recovered plaintext code")
    retry = host.write("/rooms", 201, body, create_key)
    require(retry["roomId"] == str(rid) and retry["code"] is None, "Retry leaked invite")
    require(host.write("/rooms", 409, {**body, "region": "other"}, create_key)["code"] == "REQUEST_CONFLICT",
            "Retry allowed changed input")
    host.write("/rooms", 409, body)
    require(host.join(old, 409)["code"] == "ACTIVITY_EXISTS", "Host joined own activity")
    require(host.get(route)["status"] == "open", "Self join consumed the invite")
    b.get(route, 404)
    b.write(route, 404, method="DELETE")
    b.write(route + "/rotate", 404)
    rotation = str(uuid4())
    rotated = host.write(route + "/rotate", 200, key=rotation)
    code = rotated["code"]
    require(code != old and rotated["expiresAt"] == room["expiresAt"], "Invalid rotation")
    require(host.write(route + "/rotate", 200, key=rotation)["code"] is None, "Replayed code")
    b.join(old, 404)
    c.join("bad!", 404)
    digest = stack.sql(f"SELECT code_hash FROM fitduel.rooms WHERE id='{rid}'")
    require(bool(re.fullmatch("[a-f0-9]{64}", digest)) and code not in digest, "Unsafe invite storage")
    stack.sql(f"INSERT INTO fitduel.blocks(actor_id,target_id) VALUES ('{b.uid}','{host.uid}')")
    require(b.join(code, 404)["code"] == "ROOM_UNAVAILABLE", "Block disclosed")
    stack.sql(f"DELETE FROM fitduel.blocks WHERE actor_id='{b.uid}'")
    require(b.idle() and c.idle(), "Failed join created activity")
    print("PASS room policy, identity, one-time codes, retry, rotation and block checks", flush=True)

    keys = [str(uuid4()), str(uuid4())]
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(g.join, " " + code.lower() + " ", (201, 404), k) for g, k in zip((b, c), keys)]
        joined = [job.result() for job in jobs]
    winners = [i for i, r in enumerate(joined) if r.get("status") == "paired"]
    require(len(winners) == 1, "Expected exactly one successful join")
    index = winners[0]
    other, excluded = (b, c) if index == 0 else (c, b)
    require(joined[1-index]["code"] == "ROOM_UNAVAILABLE" and excluded.idle(), "Extra reservation")
    paired = joined[index]
    mid = UUID(paired["matchId"])
    require(paired["seat"] == 2 and paired["code"] is None and paired["prepareBy"], "Missing second seat")
    require(other.join(code, 201, keys[index])["matchId"] == str(mid), "Retry duplicated match")
    other.join(old, 409, keys[index])
    for seat, player in enumerate([host, other], 1):
        require(player.get("/activity") == {"kind": "match", "id": str(mid)}, "Wrong match activity")
        view = player.get(f"/matches/{mid}/room")
        require(view["seat"] == seat and view["roomId"] == str(rid) and view["seats"] == [
            {"seat": 1, "handle": host.handle}, {"seat": 2, "handle": other.handle}],
            "Seats disagree or contain private fields")
    excluded.get(route, 404)
    excluded.get(f"/matches/{mid}/room", 404)
    excluded.join(code, 404)
    other.write(route, 409, method="DELETE")
    require(stack.sql(f"SELECT count(*) FROM fitduel.players WHERE match_id='{mid}'") == "2", "Extra seat")
    require(stack.sql(f"SELECT count(*) FROM fitduel.matches WHERE room_id='{rid}'") == "1", "Extra match")
    other.write(route + "/leave", 204)
    other.write(route + "/leave", 204)
    require(host.idle() and other.idle() and host.get(route)["reason"] == "cancelled", "Orphan on leave")
    print("PASS concurrent joins, seat isolation, activity recovery and paired cancellation", flush=True)

    room = host.write("/rooms", 201, body)
    route = "/rooms/" + room["roomId"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        cancel = pool.submit(host.write, route, (204, 409), method="DELETE")
        join = pool.submit(excluded.join, room["code"], (201, 404))
        closed, admitted = cancel.result(), join.result()
    if closed:
        require(closed["code"] == "ROOM_CHANGED" and admitted["status"] == "paired", "Invalid race winner")
        host.write(route + "/leave", 204)
    else:
        require(admitted["code"] == "ROOM_UNAVAILABLE", "Joined a closed room")
    require(host.idle() and excluded.idle(), "Orphan after cancellation race")

    room = host.write("/rooms", 201, body)
    stack.sql(f"UPDATE fitduel.rooms SET expires_at=now()-interval '1 second' WHERE id='{UUID(room['roomId'])}'")
    excluded.join(room["code"], 404)
    require(host.idle() and host.get("/rooms/" + room["roomId"])["status"] == "expired", "Expired room")
    room = host.write("/rooms", 201, body)
    paired = excluded.join(room["code"])
    mid = UUID(paired["matchId"])
    stack.sql(f"UPDATE fitduel.matches SET deadline_at=now()-interval '1 second' WHERE id='{mid}'")
    wait_for(lambda: stack.sql(f"SELECT state FROM fitduel.matches WHERE id='{mid}'") == "void",
             "worker void on preparation deadline")
    require(host.idle() and excluded.idle(), "Orphan after deadline")
    room = host.write("/rooms", 201, body)
    other.join(room["code"])
    call(stack, "/auth/logout", 204, cookie=other.cookie, csrf=other.csrf)
    require(host.idle() and host.get("/rooms/" + room["roomId"])["reason"] == "session_ended",
            "Logout left the other player reserved")
    for _ in range(16):
        if excluded.join("invalid", (404, 429))["code"] == "RATE_LIMITED":
            break
    else:
        raise RuntimeError("Missing room attempt limit")
    print("PASS cancel/join race, code expiry, unattended cleanup, logout and request limits", flush=True)
