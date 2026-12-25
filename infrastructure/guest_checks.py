"""Exercise the public HTTP contract on the disposable test database only."""

import json
from concurrent.futures import ThreadPoolExecutor
from http.cookies import SimpleCookie
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import UUID, uuid4

from verify import TestStack, require

GUEST = {"rulesetVersion": 1, "policyVersion": "guest-v1", "accepted": True}


def call(stack: TestStack, route: str, expected: int | tuple[int, ...], *,
         cookie: str = "", csrf: str = "", origin: str | None = None,
         key: str = "", body: dict | None = None, method: str | None = None) -> tuple[dict, str, int]:
    headers = {"Origin": stack.origin if origin is None else origin}
    if cookie:
        headers["Cookie"] = cookie
    if csrf:
        headers["X-CSRF-Token"] = csrf
    if key:
        headers["Idempotency-Key"] = key
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request(stack.origin + "/api/v1" + route, headers=headers,
                      method=method or ("POST" if route.startswith("/auth/") else "GET"),
                      data=json.dumps(body).encode() if body is not None else None)
    try:
        response = urlopen(request, timeout=10)
    except HTTPError as error:
        response = error
    with response:
        status = response.status
        raw = response.read()
        require(status in ((expected,) if isinstance(expected, int) else expected),
                f"{route} returned {status}, expected {expected}")
        require(response.headers.get("Cache-Control") == "no-store", "Identity was cacheable")
        data = json.loads(raw) if raw else {}
        if status >= 400:
            require(set(data) in ({"code", "requestId", "message"},
                                  {"code", "requestId", "message", "retryAfterMs"}), "Unexpected error fields")
            require(str(UUID(data["requestId"])) == response.headers["X-Request-ID"], "Wrong request ID")
            if status == 429:
                require(0 < data["retryAfterMs"] <= 60000 and int(response.headers["Retry-After"]) > 0,
                        "Missing backoff")
        return data, response.headers.get("Set-Cookie", ""), status


def guest_checks(stack: TestStack) -> None:
    require(stack.sql("SELECT current_database()") == "fitduel_test", "Expected disposable DB")
    spec = json.loads(stack.read("/api/openapi.json")[1])
    for method, path, success in (("post", "/auth/guest", "201"), ("get", "/me", "200"),
                                  ("get", "/activity", "200"), ("post", "/auth/touch", "200"),
                                  ("post", "/auth/logout", "204")):
        responses = spec["paths"]["/api/v1" + path][method]["responses"]
        require(success in responses and "403" in responses, "Missing guest OpenAPI response")
    call(stack, "/me", 401)
    call(stack, "/activity", 401)
    call(stack, "/auth/guest", 403, body=GUEST, key=str(uuid4()), origin="https://other.invalid")
    call(stack, "/auth/guest", 422, body=GUEST)
    call(stack, "/auth/guest", 422, body={**GUEST, "userId": str(uuid4())}, key=str(uuid4()))
    call(stack, "/auth/guest", 413, body={"x": "x"*17000})
    call(stack, "/auth/guest", 422, body={**GUEST, "accepted": False}, key=str(uuid4()))
    call(stack, "/auth/guest", 409, body={**GUEST, "rulesetVersion": 2}, key=str(uuid4()))
    before = int(stack.sql("SELECT count(*) FROM fitduel.users"))
    key = str(uuid4())

    def create() -> tuple[dict, str, int]:
        return call(stack, "/auth/guest", (201, 409), body=GUEST, key=key)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: create(), range(2)))
    require(sorted(result[2] for result in results) == [201, 409], "Duplicate guest creation")
    require(int(stack.sql("SELECT count(*) FROM fitduel.users")) == before + 1, "Orphan guest")
    a, header, _ = next(result for result in results if result[2] == 201)
    require("HttpOnly" in header and "SameSite=lax" in header and "Max-Age=43200" in header
            and "Path=/api/v1" in header and "Domain" not in header, "Wrong guest cookie")
    ca = header.split(";")[0]
    token = next(iter(SimpleCookie(ca).values())).value
    b, header_b, _ = call(stack, "/auth/guest", 201, body=GUEST, key=str(uuid4()))
    cb = header_b.split(";")[0]
    uid = UUID(a["user"]["id"])
    other = UUID(b["user"]["id"])
    require(uid != other and a["user"]["handle"] != b["user"]["handle"] and ca != cb, "Identity collision")
    require(a["capabilities"] == ["solo","privateLobby"] and a["user"]["kind"] == "guest",
            "Wrong guest capabilities")
    credentials = stack.sql(f"SELECT token_hash, csrf_hash FROM fitduel.sessions WHERE user_id='{uid}'")
    require(len(credentials) == 129 and token not in credentials and a["csrfToken"] not in credentials,
            "Plaintext credential in database")
    require(stack.sql(f"SELECT count(*) FROM fitduel.acceptances WHERE user_id='{uid}' "
                      "AND policy='guest' AND version='guest-v1'") == "1", "Missing acknowledgement")
    require(call(stack, "/me", 200, cookie=ca)[0] == a, "Refresh should preserve the session")
    call(stack, "/me", 401, cookie=ca + "0")
    call(stack, "/me?userId=" + str(uid), 422, cookie=cb)
    call(stack, "/me/" + str(uid), 404, cookie=cb)
    call(stack, "/auth/guest", 409, body=GUEST, key=key, cookie=cb, csrf=b["csrfToken"])
    replay, reset, _ = call(stack, "/auth/guest", 201, body=GUEST, key=key, cookie=ca, csrf=a["csrfToken"])
    require(replay == a and not reset, "Retry changed guest credentials")
    call(stack, "/auth/guest", 409, body={**GUEST, "accepted": False}, key=key, cookie=ca, csrf=a["csrfToken"])
    print("PASS policy, race-safe creation, digest storage, identity and safe retries", flush=True)

    # Room and match reservations now require real FK targets, covered in room_checks.
    for kind in ("ticket",):
        destination = uuid4()
        stack.sql(f"DELETE FROM fitduel.activities WHERE user_id='{uid}'; "
                  f"INSERT INTO fitduel.activities (user_id, {kind}_id) VALUES ('{uid}', '{destination}')")
        require(call(stack, "/activity", 200, cookie=ca)[0] == {"kind": kind, "id": str(destination)},
                "Incorrect activity")
        require(call(stack, "/activity", 200, cookie=cb)[0] == {"kind": "idle", "id": None},
                "Cross-player activity disclosure")
    call(stack, "/activity?userId=" + str(uid), 422, cookie=cb)
    require(stack.sql("SELECT has_table_privilege('fitduel_app','fitduel.activities','INSERT')") == "f",
            "Runtime can fabricate reservations")
    stack.sql(f"""
        DO $$ BEGIN
            BEGIN
                UPDATE fitduel.activities SET room_id=gen_random_uuid() WHERE user_id='{uid}';
                RAISE EXCEPTION 'Allowed a guest to occupy a room and a match';
            EXCEPTION WHEN check_violation THEN NULL;
            END;
            BEGIN
                INSERT INTO fitduel.activities (user_id, room_id) VALUES ('{uid}', gen_random_uuid());
                RAISE EXCEPTION 'Allowed duplicate guest activity';
            EXCEPTION WHEN unique_violation THEN NULL;
            END;
        END $$;
    """)
    stack.sql(f"DELETE FROM fitduel.activities WHERE user_id='{uid}'")
    call(stack, "/auth/logout", 403, cookie=ca)
    call(stack, "/auth/logout", 403, cookie=ca, csrf=b["csrfToken"])
    call(stack, "/auth/logout", 403, cookie=ca, csrf=a["csrfToken"], origin="null")
    call(stack, "/auth/touch", 403, cookie=ca, csrf=b["csrfToken"])
    renewed = call(stack, "/auth/touch", 200, cookie=ca, csrf=a["csrfToken"])[0]
    require(renewed["sessionExpiresAt"] == a["sessionExpiresAt"] and
            renewed["idleExpiresAt"] > a["idleExpiresAt"], "Incorrect idle renewal")
    _, deleted, _ = call(stack, "/auth/logout", 204, cookie=ca, csrf=a["csrfToken"])
    require("Max-Age=0" in deleted, "Cookie was not expired")
    call(stack, "/me", 401, cookie=ca)
    call(stack, "/auth/touch", 401, cookie=ca, csrf=a["csrfToken"])
    call(stack, "/me", 200, cookie=cb)
    print("PASS activity ownership, Origin, CSRF, renewal, logout and revoked cookie replay", flush=True)

    stack.sql(f"UPDATE fitduel.users SET status='suspended' WHERE id='{other}'")
    call(stack, "/me", 401, cookie=cb)
    stack.sql(f"UPDATE fitduel.users SET status='active' WHERE id='{other}'; "
              f"UPDATE fitduel.sessions SET last_seen_at=now()-interval '31 minutes' WHERE user_id='{other}'")
    call(stack, "/me", 401, cookie=cb)
    call(stack, "/auth/touch", 401, cookie=cb, csrf=b["csrfToken"])
    stack.sql("UPDATE fitduel.sessions SET created_at=now()-interval '13 hours', last_seen_at=now(), "
              f"expires_at=now()-interval '1 hour' WHERE user_id='{other}'")
    call(stack, "/me", 401, cookie=cb)
    stack.sql(f"UPDATE fitduel.sessions SET expires_at=now()+interval '1 hour' WHERE user_id='{other}'; "
              f"UPDATE fitduel.users SET expires_at=now()-interval '1 second' WHERE id='{other}'")
    call(stack, "/me", 401, cookie=cb)
    stack.sql("SELECT fitduel.prune_guests()")
    require(stack.sql(f"SELECT count(*) FROM fitduel.users WHERE id='{other}'") == "0", "Guest cleanup failed")
    require(stack.sql(f"SELECT count(*) FROM fitduel.users WHERE id='{uid}'") == "1", "Active guest removed")
    for _ in range(14):
        if call(stack, "/auth/guest", (422, 429), body={**GUEST, "accepted": False}, key=str(uuid4()))[2] == 429:
            break
    else:
        raise RuntimeError("Guest creation not rate limited")
    print("PASS idle, absolute and guest expiry, suspension, cleanup and throttling", flush=True)
