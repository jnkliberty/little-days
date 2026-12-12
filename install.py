#!/usr/bin/env python3
"""Install Little Days on one computer with Docker. Run it from this folder: python3 install.py

It asks for the adults (a name and a role each), a household passcode, the child, the app address, and the
time zone. Use --dry-run to check Docker and the SQLite setup without writing files. Answers can also come from standard
input, one line each, in the order they are asked (see sample/answers.txt).
"""
import getpass
import json
import os
import re
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import uuid
from datetime import date
from pathlib import Path
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
COMPOSE_FILE = "compose.sqlite.yaml"
USERNAME = re.compile(r"^[A-Za-z0-9._@+-]{1,150}$")
GATEWAY_URL = "http://127.0.0.1:18084"


class AnswerError(Exception):
    pass


class StepError(Exception):
    def __init__(self, step: str, message: str):
        super().__init__(f"{step}: {message}")


def origin_parts(origin: str) -> tuple[str, int]:
    try:
        parsed = urlparse(origin.strip())
        port = parsed.port
    except ValueError:
        raise AnswerError("Use a valid host name and a port from 1 to 65535.") from None
    if port == 0:
        raise AnswerError("Use a port from 1 to 65535.")
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise AnswerError("The address must start with https:// and hold only a host name and an optional port, such as https://localhost")
    return parsed.hostname, port or 443


def normalize_origin(origin: str) -> str:
    """The one form a browser sends in its Origin header: lower-case host, no default port, no trailing slash."""
    host, port = origin_parts(origin)
    shown = f"[{host}]" if ":" in host else host
    return f"https://{shown}" + ("" if port == 443 else f":{port}")


def check_username(value: str) -> str:
    value = value.strip()
    if not USERNAME.match(value):
        raise AnswerError("Use 1 to 150 letters, digits, or . _ @ + - with no spaces.")
    return value


def check_role(value: str) -> str:
    if value not in ("owner", "caregiver"):
        raise AnswerError("Type owner or caregiver.")
    return value


def check_child_name(value: str) -> str:
    if not 1 <= len(value.strip()) <= 100:
        raise AnswerError("Use 1 to 100 characters.")
    return value.strip()


def household_text(adults: list[dict]) -> str:
    names = [adult["username"] for adult in adults]
    if not adults or len(set(names)) != len(names):
        raise AnswerError("List at least one adult, and give each adult a different name.")
    if not any(adult["role"] == "owner" for adult in adults):
        raise AnswerError("At least one adult must be an owner.")
    return json.dumps({"adults": adults}, indent=2) + "\n"


def check_passcode(value: str) -> str:
    length = len(unicodedata.normalize("NFKC", value))
    if length < 10 or length > 256:
        raise AnswerError("The passcode needs 10 to 256 characters.")
    return value


def check_birth_date(value: str) -> str:
    try:
        born = date.fromisoformat(value.strip())
    except ValueError:
        raise AnswerError("Type the birth date as YYYY-MM-DD.") from None
    if born > date.today() or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value.strip()):
        raise AnswerError("Type the birth date as YYYY-MM-DD, today or earlier.")
    return value.strip()


def check_zone(value: str) -> str:
    try:
        ZoneInfo(value.strip())
    except Exception:
        raise AnswerError("Type a time zone name such as America/Chicago.") from None
    return value.strip()


def local_zone() -> str:
    """The computer's own zone name from /etc/localtime, or UTC when it cannot be read."""
    try:
        name = "/".join(Path(os.path.realpath("/etc/localtime")).parts[-2:])
        return check_zone(name)
    except (OSError, AnswerError):
        return "UTC"


def env_text(origin: str, zone: str, uid: int, gid: int) -> str:
    origin = normalize_origin(origin)
    host, port = origin_parts(origin)
    return (
        "# Written by install.py. Add the AI settings here to turn AI on; see README.md.\n"
        f"COMPOSE_FILE={COMPOSE_FILE}\n"
        f"LITTLE_DAYS_ORIGIN={origin}\n"
        f"LITTLE_DAYS_HOST={host}\n"
        f"LITTLE_DAYS_HTTPS_PORT={port}\n"
        "LITTLE_DAYS_BIND=127.0.0.1\n"
        f"TZ={zone}\n"
        f"LITTLE_DAYS_UID={uid}\n"
        f"LITTLE_DAYS_GID={gid}\n"
    )


def run_steps(steps) -> None:
    total = len(steps)
    for number, (title, action) in enumerate(steps, 1):
        print(f"Step {number} of {total}: {title}", flush=True)
        action()


def compose(*args: str, stdin: str | None = None, origin: str | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "LITTLE_DAYS_ORIGIN": origin} if origin else None
    result = subprocess.run(["docker", "compose", "-f", COMPOSE_FILE, *args], cwd=ROOT, env=env, input=stdin, capture_output=True, text=True)
    if result.returncode != 0:
        tail = (result.stderr or result.stdout).strip().splitlines()[-6:]
        raise StepError(" ".join(args[:3]), "failed. " + " | ".join(tail))
    return result


def ask(prompt: str, check, default: str = "") -> str:
    while True:
        text = input(f"{prompt}{f' [{default}]' if default else ''}: ").strip() or default
        try:
            return check(text)
        except AnswerError as error:
            print(f"  {error}")
            if not sys.stdin.isatty():
                raise SystemExit(f"Stopped: {error}") from None


def ask_adults() -> list[dict]:
    adults: list[dict] = []
    while True:
        first = not adults
        name = ask(f"Adult {len(adults) + 1} name (used to sign in)", check_username)
        role = ask("Role, owner or caregiver (a caregiver sees fewer records)", check_role, "owner" if first else "caregiver")
        label = input("Name to show on screens (press Enter to use the sign-in name): ").strip()
        adults.append({"username": name, "role": role, **({"label": label[:100]} if label else {})})
        if input("Add another adult? [y/N]: ").strip().lower() != "y":
            return adults


def secret(prompt: str) -> str:
    # With answers piped in, read them from standard input; getpass would read the terminal instead.
    return getpass.getpass(prompt) if sys.stdin.isatty() else input(prompt)


def ask_passcode() -> str:
    while True:
        try:
            first = check_passcode(secret("Household passcode (10 or more characters): "))
        except AnswerError as error:
            print(f"  {error}")
            if not sys.stdin.isatty():
                raise SystemExit(f"Stopped: {error}") from None
            continue
        if secret("Type it again: ") == first:
            return first
        print("  The two entries differ.")
        if not sys.stdin.isatty():
            raise SystemExit("Stopped: the two passcode entries differ.")


def gateway_request(path: str, origin: str, method: str = "GET", body=None, cookie: str = "", csrf: str = ""):
    headers = {"content-type": "application/json", "origin": origin}
    if cookie:
        headers["cookie"] = cookie
    if csrf:
        headers["x-csrf-token"] = csrf
    request = urllib.request.Request(GATEWAY_URL + path, method=method, headers=headers, data=None if body is None else json.dumps(body).encode())
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read() or b"{}"), response.headers
    except urllib.error.HTTPError as error:
        raise StepError("child setup", f"the app answered {error.code} for {method} {path}") from None


def create_child(origin: str, owner: str, passcode: str, name: str, birth: str) -> None:
    session, _ = gateway_request("/api/session", origin)
    login, headers = gateway_request("/api/session", origin, "POST", {"username": owner, "passcode": passcode}, csrf=session["csrf"])
    cookie = (headers.get("set-cookie") or "").split(";", 1)[0]
    if not cookie:
        raise StepError("child setup", "sign-in returned no session")
    saved, _ = gateway_request("/api/children", origin, "POST", {"operationId": str(uuid.uuid4()), "firstName": name, "birthDate": birth}, cookie=cookie, csrf=login["csrf"])
    if saved.get("status") != "saved":
        raise StepError("child setup", "the child was not saved")
    state, _ = gateway_request("/api/state", origin, cookie=cookie)
    child = state.get("child") or {}
    if child.get("name") != name or child.get("birthDate") != birth:
        raise StepError("child setup", "the saved child did not match your answers")


def check_new_install() -> None:
    if os.path.lexists(ROOT / ".env") or os.path.lexists(DATA):
        raise SystemExit("This folder already has an install (.env or data/). Keep it intact and use a new folder.")


def prepare_files(answers: dict) -> None:
    check_new_install()
    DATA.mkdir(mode=0o700)
    (DATA / "gateway").mkdir(mode=0o700)
    fd = os.open(ROOT / ".env", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(env_text(answers["origin"], answers["zone"], os.getuid(), os.getgid()))


def build_and_prepare(answers: dict) -> None:
    check_new_install()
    if compose("ps", "--all", "--quiet", origin=answers["origin"]).stdout.strip():
        raise SystemExit("This Docker project already has containers. Check the existing folder. To retire a test install, run docker compose down there.")
    print("Building the app image. The first run downloads images and can take a few minutes.", flush=True)
    compose("build", "gateway", origin=answers["origin"])
    prepare_files(answers)


def step_create_accounts(adults: list[dict]) -> None:
    household = household_text(adults)
    for mode in ("--dry-run", "--apply"):
        compose("run", "--rm", "--no-deps", "-T", "gateway", "node", "server/init-local.ts", mode, stdin=household)


def step_set_passcode(passcode: str) -> None:
    compose("run", "--rm", "--no-deps", "-T", "gateway", "node", "server/passcode.ts", stdin=passcode)


def step_start_gateway() -> None:
    compose("up", "-d", "--wait", "--wait-timeout", "120", "gateway", "caddy")


def step_create_child(answers: dict, passcode: str) -> None:
    owner = next(adult["username"] for adult in answers["adults"] if adult["role"] == "owner")
    create_child(answers["origin"], owner, passcode, answers["child"], answers["birth"])


def main() -> int:
    if sys.argv[1:] == ["--dry-run"]:
        compose("config", "--quiet", origin="https://localhost")
        print("SQLite configuration passed. Setup would create a household, set its passcode, start the app and add a child.")
        return 0
    if len(sys.argv) > 1:
        print(__doc__)
        return 0 if sys.argv[1] in ("--help", "-h") else 2
    if subprocess.run(["docker", "compose", "version"], capture_output=True).returncode != 0:
        raise SystemExit("Docker with the compose plugin is required.")
    started = time.monotonic()
    answers = {
        "origin": ask("App address", normalize_origin, "https://localhost"),
        "zone": ask("Time zone", check_zone, os.environ.get("TZ") or local_zone()),
        "adults": ask_adults(),
    }
    passcode = ask_passcode()
    answers["child"] = ask("Child's first name", check_child_name)
    answers["birth"] = ask("Child's birth date (YYYY-MM-DD)", check_birth_date)
    household_text(answers["adults"])
    build_and_prepare(answers)
    run_steps([
        ("create the adult accounts", lambda: step_create_accounts(answers["adults"])),
        ("set the household passcode", lambda: step_set_passcode(passcode)),
        ("start the app", step_start_gateway),
        ("add your child", lambda: step_create_child(answers, passcode)),
    ])
    print(f"Done in {int(time.monotonic() - started)} seconds. Open {answers['origin']} and sign in with the passcode.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except StepError as error:
        raise SystemExit(f"Stopped at {error}. Nothing after this step ran. Fix the cause and read README.md before you try again.")
    except KeyboardInterrupt:
        raise SystemExit("Stopped.")
