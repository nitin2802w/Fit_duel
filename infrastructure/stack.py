"""Run from the repo with Python 3.12+ and Docker Compose. No host pip install required."""

import argparse
import os
import re
import secrets
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KEYS = ("POSTGRES_PASSWORD", "APP_DB_PASSWORD", "SESSION_KEY", "ROOM_HMAC_KEY")


def template(*, test_port: int | None = None) -> str:
    text = (ROOT / ".env.example").read_text(encoding="utf-8")
    for name in KEYS:
        text = text.replace(f"{name}=\n", f"{name}={secrets.token_hex(32)}\n")
    if test_port is not None:
        text = text.replace("APP_ENV=local", "APP_ENV=test").replace("WEB_PORT=8081", f"WEB_PORT={test_port}")
        text += "DB_NAME=fitduel_test\n"
    return text


def validate(text: str, *, test: bool = False) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or not re.fullmatch(r"[A-Z][A-Z_0-9]*", key) or key in values:
            raise ValueError("Invalid or duplicate environment variable")
        values[key] = value.strip()
    for key in KEYS:
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", values.get(key, "")):
            raise ValueError(f"Missing or invalid {key}")
    if len({values[key] for key in KEYS}) != len(KEYS):
        raise ValueError("Use a different secret for each service")
    port = values.get("WEB_PORT", "")
    if not port.isdecimal() or not 1024 <= int(port) <= 65535:
        raise ValueError("Invalid WEB_PORT")
    expected = ("test", "fitduel_test") if test else ("local", "fitduel")
    if (values.get("APP_ENV"), values.get("DB_NAME", "fitduel")) != expected:
        raise ValueError("Refusing an unexpected environment or database")
    if any(values.get("ENABLE_" + flag, "false") != "false" for flag in ("PRIVATE","CASUAL","RANKED","CUPS")):
        raise ValueError("All multiplayer modes must be disabled")
    return values


def initialize() -> dict[str, str]:
    path = ROOT / ".env"
    if not path.exists():
        text = template()
        validate(text)
        with open(path, "x", encoding="utf-8", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
            f.write(text)
        print("Created .env with private local credentials.")
    settings = validate(path.read_text(encoding="utf-8"))
    print("Local configuration validated.")
    return settings


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init", "up", "verify"))
    action = parser.parse_args().action
    if action == "verify":
        from verify import verify
        verify()
        return
    settings = initialize()
    if action == "up":
        subprocess.run(["docker", "compose", "up", "-d", "--build", "--wait",
                        "--wait-timeout", "180"], cwd=ROOT, check=True)
        print(f"FitDuel is ready at http://127.0.0.1:{settings['WEB_PORT']}/")


if __name__ == "__main__":
    main()
