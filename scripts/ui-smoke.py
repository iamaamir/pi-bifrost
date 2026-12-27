#!/usr/bin/env python3
from __future__ import annotations

import base64
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from collections.abc import Iterable, Sequence
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import ExitStack, closing, suppress
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from typing import Any, TypedDict, cast
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "screenshots" / "ui-smoke"
PI = os.environ.get("PI_BIN") or str(ROOT / "node_modules" / ".bin" / "pi")
FAKE_SERVER = ROOT / "scripts" / "fake-provider-server.mjs"
OUTBOUND_GUARD = ROOT / "scripts" / "test-outbound-guard.cjs"

WIDTH = 120
HEIGHT = 36
TABSTOP = 8

# Mirrors CONSENT_POOL in scripts/fake-provider-server.mjs. The consent capture
# registers this whole pool so probeTargets plans 20 models, the case where an
# over-tall dialog would scroll its own title and leading ids off a 60x24 screen.
CONSENT_POOL = [
    "config-consent",
    "claude-sonnet-4-5-20250929",
    "claude-haiku-4-5-20251001",
    "gpt-5.1-codex-mini",
    "gemini-2.5-pro-preview-06-05",
    "deepseek-v3.2-exp",
    "kimi-k2-thinking-0905",
    "qwen3-coder-480b-a35b",
    "glm-4.6-air",
    "llama-4-maverick-17b",
    "mistral-large-2411",
    "grok-4-fast-reasoning",
    "sonar-pro-reasoning",
    "command-a-03-2025",
    "nova-pro-v1",
    "phi-4-reasoning-plus",
    "ernie-4.5-turbo",
    "yi-lightning",
    "minimax-m2-0905",
    "step-3-flash",
]

ANSI_LOG = OUT / "pi-tui.log"

# Cleanup bounds. SIGTERM asks the capture to exit; a bounded wait and then a
# group-wide SIGKILL cover a leader or descendant that ignores it. Success
# needs two consecutive scans with no member except the anchor, because one
# listing can miss a process forked after its directory read.
LAUNCH_TIMEOUT = 5.0
TERM_TIMEOUT = 2.0
KILL_TIMEOUT = 3.0
POLL_INTERVAL = 0.05
SETTLED_SCANS = 2


@dataclass
class Cell:
    ch: str = " "
    fg: tuple[int, int, int] = (208, 208, 208)
    bg: tuple[int, int, int] = (15, 15, 15)


class Screen:
    def __init__(self, width: int, height: int):
        self.width = width
        self.height = height
        self.rows: list[list[Cell]] = [[Cell() for _ in range(width)] for _ in range(height)]
        self.row = 0
        self.col = 0
        self.saved = (0, 0)
        self.saved_screen: list[list[Cell]] | None = None
        self.saved_fg = (208, 208, 208)
        self.saved_bg = (15, 15, 15)
        self.alt_screen = False
        self.fg = (208, 208, 208)
        self.bg = (15, 15, 15)
        # Writing the last column leaves the cursor there; the wrap happens on
        # the next printable character. TUI frames pad every row to the full
        # width, so wrapping eagerly inserts a blank row per line and shifts the
        # rest of the frame, which is what hid the approval overlay.
        self.wrap_pending = False

    def clear_all(self) -> None:
        self.rows = [[Cell() for _ in range(self.width)] for _ in range(self.height)]
        self.row = 0
        self.col = 0
        self.wrap_pending = False

    def save_screen(self) -> None:
        self.saved_screen = [[Cell(cell.ch, cell.fg, cell.bg) for cell in row] for row in self.rows]
        self.saved_fg = self.fg
        self.saved_bg = self.bg

    def restore_screen(self) -> None:
        if self.saved_screen is None:
            self.clear_all()
            self.fg = (208, 208, 208)
            self.bg = (15, 15, 15)
            self.alt_screen = False
            return
        self.rows = [[Cell(cell.ch, cell.fg, cell.bg) for cell in row] for row in self.saved_screen]
        self.fg = self.saved_fg
        self.bg = self.saved_bg
        self.alt_screen = False

    def clear_line(self, mode: int) -> None:
        if not (0 <= self.row < self.height):
            return
        if mode == 2:
            start, end = 0, self.width
        elif mode == 1:
            start, end = 0, min(self.width, self.col + 1)
        else:
            start, end = self.col, self.width
        for c in range(start, end):
            self.rows[self.row][c] = Cell()

    def scroll_up(self) -> None:
        self.rows.pop(0)
        self.rows.append([Cell() for _ in range(self.width)])
        self.row = self.height - 1

    def newline(self) -> None:
        self.col = 0
        self.wrap_pending = False
        self.row += 1
        if self.row >= self.height:
            self.scroll_up()

    def put(self, ch: str) -> None:
        if ch == "\n":
            self.newline()
            return
        if ch == "\r":
            self.col = 0
            self.wrap_pending = False
            return
        if ch == "\b":
            self.col = max(0, self.col - 1)
            self.wrap_pending = False
            return
        if ch == "\t":
            self.col = min(self.width - 1, ((self.col // TABSTOP) + 1) * TABSTOP)
            self.wrap_pending = False
            return

        if not (0 <= self.row < self.height):
            return
        if self.wrap_pending:
            self.newline()
        if 0 <= self.row < self.height and 0 <= self.col < self.width:
            self.rows[self.row][self.col] = Cell(ch=ch, fg=self.fg, bg=self.bg)
        if self.col + 1 >= self.width:
            self.col = self.width - 1
            self.wrap_pending = True
        else:
            self.col += 1

    def csi(self, final: str, params: str) -> None:
        cleaned = params.replace("?", "")
        raw = [p for p in cleaned.split(";") if p != ""] if cleaned else []
        ints = []
        for p in raw:
            try:
                ints.append(int(p))
            except ValueError:
                return

        if final in ("H", "f", "G", "A", "B", "C", "D"):
            self.wrap_pending = False

        if final in ("H", "f"):
            r = (ints[0] if len(ints) >= 1 else 1) - 1
            c = (ints[1] if len(ints) >= 2 else 1) - 1
            self.row = max(0, min(self.height - 1, r))
            self.col = max(0, min(self.width - 1, c))
            return

        if final == "G":
            c = (ints[0] if ints else 1) - 1
            self.col = max(0, min(self.width - 1, c))
            return

        if final == "A":
            self.row = max(0, self.row - (ints[0] if ints else 1))
            return
        if final == "B":
            self.row = min(self.height - 1, self.row + (ints[0] if ints else 1))
            return
        if final == "C":
            self.col = min(self.width - 1, self.col + (ints[0] if ints else 1))
            return
        if final == "D":
            self.col = max(0, self.col - (ints[0] if ints else 1))
            return

        if final == "J":
            mode = ints[0] if ints else 0
            if mode == 2:
                self.clear_all()
            elif mode == 0:
                for r in range(self.row, self.height):
                    start = self.col if r == self.row else 0
                    for c in range(start, self.width):
                        self.rows[r][c] = Cell()
            return

        if final == "K":
            self.clear_line(ints[0] if ints else 0)
            return

        if final == "s":
            self.saved = (self.row, self.col)
            return
        if final == "u":
            self.row, self.col = self.saved
            return

        if final == "m":
            self.apply_sgr(ints or [0])
            return

        if final in ("h", "l") and ints and ints[0] in (1047, 1048, 1049):
            if final == "h":
                self.save_screen()
                self.alt_screen = True
                self.clear_all()
                self.fg = (208, 208, 208)
                self.bg = (15, 15, 15)
            else:
                self.restore_screen()
            return

    def apply_sgr(self, codes: list[int]) -> None:
        i = 0
        while i < len(codes):
            code = codes[i]
            if code == 0:
                self.fg = (208, 208, 208)
                self.bg = (15, 15, 15)
            elif code == 39:
                self.fg = (208, 208, 208)
            elif code == 49:
                self.bg = (15, 15, 15)
            elif code in FG_8:
                self.fg = FG_8[code]
            elif code in BG_8:
                self.bg = BG_8[code]
            elif code == 38 and i + 4 < len(codes) and codes[i + 1] == 2:
                self.fg = (codes[i + 2], codes[i + 3], codes[i + 4])
                i += 4
            elif code == 48 and i + 4 < len(codes) and codes[i + 1] == 2:
                self.bg = (codes[i + 2], codes[i + 3], codes[i + 4])
                i += 4
            i += 1

    def parse(self, data: str) -> None:
        i = 0
        while i < len(data):
            ch = data[i]
            if ch != "\x1b":
                self.put(ch)
                i += 1
                continue

            if i + 1 >= len(data):
                break
            nxt = data[i + 1]
            if nxt == "[":
                j = i + 2
                while j < len(data):
                    c = data[j]
                    if "@" <= c <= "~":
                        self.csi(c, data[i + 2 : j])
                        j += 1
                        break
                    j += 1
                i = j
                continue
            if nxt == "]":
                j = i + 2
                while j < len(data):
                    if data[j] == "\a":
                        j += 1
                        break
                    if data[j] == "\x1b" and j + 1 < len(data) and data[j + 1] == "\\":
                        j += 2
                        break
                    j += 1
                i = j
                continue
            if nxt == "7":
                self.saved = (self.row, self.col)
                i += 2
                continue
            if nxt == "8":
                self.row, self.col = self.saved
                i += 2
                continue
            if nxt == "c":
                self.clear_all()
                self.fg = (208, 208, 208)
                self.bg = (15, 15, 15)
                i += 2
                continue
            i += 2

    def lines(self) -> list[str]:
        return ["".join(cell.ch for cell in row).rstrip() for row in self.rows]

    def draw(self, path: Path) -> None:
        Image, ImageDraw, _ = pillow()
        font = load_font(18)
        cell_w = int(max(10, font.getbbox("M")[2] - font.getbbox("M")[0] + 1))
        cell_h = int(max(18, font.getbbox("Ag")[3] - font.getbbox("Ag")[1] + 4))
        margin = 12
        img = Image.new("RGB", (self.width * cell_w + margin * 2, self.height * cell_h + margin * 2), (8, 8, 8))
        draw = ImageDraw.Draw(img)

        for y, row in enumerate(self.rows):
            x = margin
            for cell in row:
                if cell.bg != (15, 15, 15):
                    draw.rectangle((x, margin + y * cell_h, x + cell_w, margin + (y + 1) * cell_h), fill=cell.bg)
                if cell.ch != " ":
                    draw.text((x, margin + y * cell_h), cell.ch, font=font, fill=cell.fg)
                x += cell_w

        img.save(path)


FG_8 = {
    30: (0, 0, 0),
    31: (220, 80, 80),
    32: (120, 200, 120),
    33: (220, 180, 80),
    34: (120, 160, 240),
    35: (200, 120, 220),
    36: (120, 220, 220),
    37: (210, 210, 210),
    90: (110, 110, 110),
    91: (255, 120, 120),
    92: (140, 240, 140),
    93: (255, 220, 120),
    94: (160, 200, 255),
    95: (240, 160, 255),
    96: (160, 255, 255),
    97: (255, 255, 255),
}
BG_8 = {
    40: (0, 0, 0),
    41: (120, 40, 40),
    42: (40, 120, 40),
    43: (120, 100, 40),
    44: (40, 60, 120),
    45: (120, 40, 120),
    46: (40, 120, 120),
    47: (180, 180, 180),
    100: (70, 70, 70),
    101: (160, 70, 70),
    102: (70, 160, 70),
    103: (160, 140, 70),
    104: (70, 90, 160),
    105: (160, 70, 160),
    106: (70, 160, 160),
    107: (220, 220, 220),
}


def pillow():
    """Import Pillow where it is used.

    The parser tests replay ANSI bytes without rendering an image, so importing
    this module must not require Pillow: `npm test` discovers them on a
    contributor machine that only ran `npm ci`.
    """
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ModuleNotFoundError as error:  # pragma: no cover - environment guard
        raise SystemExit(
            "Pillow is required to render UI snapshots. Install it with `python3 -m pip install Pillow`."
        ) from error
    return Image, ImageDraw, ImageFont


def load_font(size: int) -> Any:
    candidates = [
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Supplemental/Menlo.ttc",
        "/System/Library/Fonts/Supplemental/Monaco.ttf",
        "/Library/Fonts/Menlo.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
    ]
    _, _, ImageFont = pillow()
    for item in candidates:
        if Path(item).exists():
            with suppress(Exception):
                return ImageFont.truetype(item, size=size)
    return ImageFont.load_default()


def set_winsize(fd: int, rows: int, cols: int) -> None:
    winsz = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsz)


class CaptureCancelled(RuntimeError):
    pass


class CaptureStop(threading.Event):
    """The main-thread signal handler must not take the Event's lock."""

    signal_requested = False

    def request_stop(self, _signum, _frame):
        self.signal_requested = True

    def is_set(self) -> bool:
        return self.signal_requested or super().is_set()


def check_cancel(cancel: threading.Event) -> None:
    if cancel.is_set():
        raise CaptureCancelled("ui-smoke cancelled")


def pause(cancel: threading.Event, seconds: float) -> None:
    deadline = time.monotonic() + seconds
    while True:
        check_cancel(cancel)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        cancel.wait(min(remaining, 0.1))


def start_fake_provider(workspace: Path, cancel: threading.Event) -> tuple[subprocess.Popen[bytes], int]:
    check_cancel(cancel)
    with (workspace / "fake-provider.stderr.log").open("wb") as diagnostics:
        proc = subprocess.Popen(
            ["node", str(FAKE_SERVER)],
            stdout=subprocess.PIPE,
            stderr=diagnostics,
            cwd=str(ROOT),
            env={**os.environ, "PORT": "0"},
        )
    try:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        os.set_blocking(fd, False)
        deadline = time.monotonic() + 10
        data = bytearray()
        while b"\n" not in data:
            check_cancel(cancel)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("local fake provider did not start within 10 seconds")
            if not select.select([fd], [], [], min(remaining, 0.1))[0]:
                continue
            try:
                chunk = os.read(fd, 1024)
            except BlockingIOError:
                continue
            if not chunk or len(data) + len(chunk) > 1024:
                raise ValueError("fake provider readiness missing or oversized")
            data.extend(chunk)
        line, _, rest = data.partition(b"\n")
        payload = json.loads(line)
        port = payload.get("port") if isinstance(payload, dict) else None
        if rest or type(port) is not int or not 1 <= port <= 65535 or proc.poll() is not None:
            raise ValueError("fake provider did not report a live local port")
        stats = fake_stats(port)
        if stats.get("attempts") != {} or stats.get("stats") != []:
            raise ValueError("fake provider did not report fresh state")
        check_cancel(cancel)
        if proc.poll() is not None:
            raise RuntimeError("fake provider exited during readiness")
        proc.stdout.close()
        return proc, port
    except BaseException:
        try:
            stop_process(proc)
        except BaseException as cleanup_error:
            print(f"provider startup cleanup failed: {cleanup_error}", file=sys.stderr)
        raise


def stop_process(proc: subprocess.Popen[bytes]) -> None:
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
        if proc.poll() is None:
            raise RuntimeError("fake provider termination could not be verified")
    finally:
        if proc.stdout is not None:
            proc.stdout.close()


class FakeStats(TypedDict):
    attempts: dict[str, int]
    stats: list[dict[str, Any]]


def fake_stats(port: int) -> FakeStats:
    with closing(HTTPConnection("127.0.0.1", port, timeout=1)) as connection:
        connection.request("GET", "/_stats")
        response = connection.getresponse()
        if response.status != 200:
            raise HTTPException(f"fake provider stats returned HTTP {response.status}")
        payload = json.loads(response.read())
    if not isinstance(payload, dict):
        raise ValueError("fake provider stats returned a non-object")
    return cast(FakeStats, payload)


def set_generation_gate(port: int, action: str, model: str) -> None:
    with closing(HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
        connection.request("POST", f"/_generation-gate/{action}?{urlencode({'model': model})}")
        response = connection.getresponse()
        if response.status != 200:
            raise HTTPException(f"fake provider gate returned HTTP {response.status}")
        result = json.loads(response.read())
    if not isinstance(result, dict) or result.get("held") != (action == "hold"):
        raise AssertionError(f"generation gate did not {action} {model}: {result}")


def wait_for_model_attempts(port: int, before: dict[str, int], models: Sequence[str], timeout: float = 25.0, *, cancel: threading.Event) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        check_cancel(cancel)
        try:
            stats = fake_stats(port)
            attempts = stats.get("attempts", {})
            if isinstance(attempts, dict) and all(int(attempts.get(model, 0)) > before.get(model, 0) for model in models):
                return
        except (OSError, HTTPException, ValueError):
            pass
        pause(cancel, 0.1)
    raise TimeoutError(f"expected bounded fake-provider requests were not observed for {', '.join(models)}")


def wait_for_closed_alternate(port: int, start: int, timeout: float = 25.0, *, cancel: threading.Event) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        check_cancel(cancel)
        requests = fake_stats(port)["stats"][start:]
        held = [entry for entry in requests if entry["kind"] == "generation"
                and entry["provider"] == "fake-backup" and entry["model"] == "healthy"]
        if len(held) == 1 and held[0].get("clientClosed") and not held[0].get("completed"):
            return
        pause(cancel, 0.1)
    raise AssertionError("Escape did not close the held alternate without completing")


def wait_for_provider_request(port: int, provider: str, model: str, timeout: float = 25.0, *, cancel: threading.Event) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        check_cancel(cancel)
        try:
            requests = fake_stats(port).get("stats", [])
            if isinstance(requests, list) and any(
                isinstance(request, dict) and request.get("provider") == provider and request.get("model") == model
                for request in requests
            ):
                return
        except (OSError, HTTPException, ValueError):
            pass
        pause(cancel, 0.1)
    raise TimeoutError(f"expected request to {provider}/{model} was not observed")


def write_agent_fixture(
    agent_dir: Path,
    port: int,
    model_inventory: Iterable[str] = (),
    only_models: Iterable[str] | None = None,
    backup_provider: bool = False,
) -> None:
    agent_dir.mkdir(parents=True, exist_ok=True)
    available = list(only_models) if only_models is not None else ["usage-exhausted", "healthy", "classifier", *model_inventory]
    models = [{"id": model_id, "reasoning": False} for model_id in available]
    (agent_dir / "models.json").write_text(json.dumps({
        "providers": {
            "fake": {
                "baseUrl": f"http://127.0.0.1:{port}/v1",
                "api": "openai-completions",
                "apiKey": "ui-fixture-only",
                "models": models,
            },
            **({"fake-backup": {
                "baseUrl": f"http://127.0.0.1:{port}/v1",
                "api": "openai-completions",
                "apiKey": "ui-fixture-backup-only",
                "models": [{"id": "healthy", "reasoning": False}],
            }} if backup_provider else {}),
        },
    }) + "\n")
    (agent_dir / "settings.json").write_text('{"retry":{"enabled":false}}\n')


def pi_test_environment(home: Path, agent_dir: Path, port: int) -> dict[str, str]:
    return {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(home),
        "PI_CODING_AGENT_DIR": str(agent_dir),
        "PI_SKIP_VERSION_CHECK": "1",
        "PI_OFFLINE": "1",
        "NODE_OPTIONS": f"--require={OUTBOUND_GUARD}",
        "BIFROST_TEST_ALLOWED_ORIGIN": f"http://127.0.0.1:{port}",
        "BIFROST_TEST_NETWORK_VIOLATIONS": str(home / "test-network-violations.log"),
    }


def assert_no_network_violations(home: Path) -> None:
    path = home / "test-network-violations.log"
    if path.exists() and path.read_text(errors="ignore"):
        raise AssertionError("test network guard recorded a blocked external request")


def assert_fake_only_inventory(home: Path, cwd: Path, agent_dir: Path, port: int) -> None:
    result = subprocess.run(
        [PI, "-e", str(ROOT), "--list-models"],
        cwd=str(cwd),
        env=pi_test_environment(home, agent_dir, port),
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    rows = [line.strip().split() for line in result.stdout.splitlines()[1:] if line.strip()]
    providers = {row[0] for row in rows}
    assert providers - {"bifrost"} == {"fake"}, result.stdout
    assert [row[1] for row in rows if row[0] == "bifrost"] == ["auto"], result.stdout
    assert_no_network_violations(home)


@dataclass
class CaptureProcess:
    """A launched capture and the session anchor that owns its process group.

    `anchor` is a direct child in a new session, so `pgid` is its PID and stays
    owned while any group member exists. Signaling is delegated to the anchor,
    which signals its own group from inside it: a reused numeric identifier
    cannot redirect a cleanup signal into an unrelated group, and no
    platform-specific handle such as pidfd is needed.
    """

    anchor: subprocess.Popen[bytes]
    pgid: int
    control: int
    master: int | None = None
    # False means the anchor could not be confirmed as the group leader at
    # launch. Ownership is re-verified before every command, so this only
    # decides whether the caller should fail immediately.
    owned: bool = True
    launch_error: str | None = None


# `capture()` runs Pi under this anchor instead of directly. The anchor keeps a
# live member in the capture's process group, reaps Pi, and performs the
# group-wide signals itself so every signal names a group it is a member of.
#
# Limits, stated for the tests and the PR: cleanup only controls the anchor's
# own session and process group, so a descendant that starts a new session or
# moves to another group (`setsid`, `setpgid`) is outside it. POSIX only; the
# membership scan needs `ps` with `-A -o pid= -o pgid= -o stat=` (verified on
# Darwin and Linux). Unsupported platforms fail closed and keep the fixture.
ANCHOR = r"""
import json, os, select, signal, sys

control = int(sys.argv[1])
command = json.loads(sys.argv[2])
status = int(sys.argv[3])

# Caught, not ignored: an inherited SIG_IGN disposition survives exec into Pi
# and would stop its own cooperative shutdown. Caught handlers reset on exec.
for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(signum, lambda *_: None)

child = os.fork()
if child == 0:
    try:
        os.set_inheritable(control, False)
        os.set_inheritable(status, False)
        for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(signum, signal.SIG_DFL)
        os.execv(command[0], command)
    except OSError as error:
        # The status pipe closes on successful exec; report a failed exec
        # before exiting. Bound the error to a single small pipe write.
        try:
            os.write(status, str(error).encode("utf-8", "replace")[:512])
        except OSError:
            pass
    finally:
        os._exit(127)

os.close(status)
# Only Pi keeps the terminal open now, so the reader sees EOF when Pi exits.
for fd in (0, 1, 2):
    try:
        os.close(fd)
    except OSError:
        pass


def sweep(signum):
    try:
        os.killpg(os.getpgrp(), signum)
    except OSError:
        pass


while True:
    ready, _, _ = select.select([control], [], [], 0.2)
    try:
        os.waitpid(child, os.WNOHANG)
    except ChildProcessError:
        pass
    if not ready:
        continue
    data = os.read(control, 1)
    if data == b"t":
        sweep(signal.SIGTERM)
    elif data == b"k" or not data:
        # A closed channel means the parent is gone: stop the group rather than
        # orphan it. SIGKILL also ends this anchor.
        sweep(signal.SIGKILL)
        sys.exit(0)
"""


def spawn_anchor(
    command: Sequence[str],
    stdio: tuple[int, int, int],
    *,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    master: int | None = None,
    pass_fds: Sequence[int] = (),
) -> CaptureProcess:
    """Start the anchor and report launch status without discarding ownership.

    EOF on the close-on-exec status pipe is the normal launch result. An exec
    error or status timeout is carried by the returned capture, so the caller
    can fail through verified cleanup. An interrupted launch closes the control
    channel; the caller must preserve the fixture if ownership was not returned.
    """
    read_fd, write_fd = os.pipe()
    try:
        with ExitStack() as readers:
            readers.callback(os.close, read_fd)
            status_read, status_write = os.pipe()
            readers.callback(os.close, status_read)
            try:
                anchor = subprocess.Popen(
                    [sys.executable or "python3", "-c", ANCHOR, str(read_fd),
                     json.dumps(list(command)), str(status_write)],
                    stdin=stdio[0],
                    stdout=stdio[1],
                    stderr=stdio[2],
                    cwd=cwd,
                    env=env,
                    start_new_session=True,
                    pass_fds=(read_fd, status_write, *pass_fds),
                )
            finally:
                os.close(status_write)
            try:
                owned = os.getpgid(anchor.pid) == anchor.pid
            except OSError:
                owned = False
            ready, _, _ = select.select([status_read], [], [], LAUNCH_TIMEOUT)
            launch_error = None
            if not ready:
                launch_error = "Pi launch status timed out"
            else:
                failure = os.read(status_read, 512)
                if failure:
                    launch_error = f"Pi launch failed: {failure.decode('utf-8', 'replace')}"
            return CaptureProcess(anchor=anchor, pgid=anchor.pid, control=write_fd,
                                  master=master, owned=owned, launch_error=launch_error)
    except BaseException:
        # Even after Popen returned, the caller may not have received the
        # capture. EOF requests the anchor's own sweep; it is not verification.
        with suppress(OSError):
            os.close(write_fd)
        raise


def spawn_pi(
    log_path: Path,
    cwd: Path,
    agent_dir: Path,
    provider: str = "fake",
    model: str = "healthy",
    enable_tools: bool = False,
    size: tuple[int, int] = (WIDTH, HEIGHT),
    *,
    fake_port: int,
    extension: Path = ROOT,
    classifier_fixture: bool = False,
) -> CaptureProcess:
    if not PI or not Path(PI).exists():
        raise SystemExit(f"pinned Pi binary not found: {PI}")

    columns, rows = size
    master, slave = pty.openpty()
    try:
        set_winsize(master, rows, columns)
        env = pi_test_environment(agent_dir.parent.parent, agent_dir, fake_port)
        env.update({
            "PI_TUI_WRITE_LOG": str(log_path),
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
        })
        if log_path.name.startswith("d04-context-") or log_path.name.startswith("classifier-test-context"):
            env["BIFROST_UI_CONTEXT"] = "1"
        capture = spawn_anchor(
            [
                PI,
                *(["-e", str(ROOT / "tests/fixtures/ui-typesafe-loopback.mjs")] if log_path.name.startswith("direct-context-") else []),
                "-e",
                str(extension),
                *(["-e", str(ROOT / "tests/fixtures/ui-classifier-provider.mjs")] if classifier_fixture else []),
                *([] if extension == ROOT else ["--no-extensions"]),
                "--approve",
                "--no-session",
                # The consent-dialog capture needs the shipped bifrost_config tool, so
                # that one scenario launches with tools instead of disabling them.
                *([] if enable_tools else ["--no-tools"]),
                "--provider",
                provider,
                "--model",
                model,
            ],
            (slave, slave, slave),
            cwd=str(cwd),
            env=env,
            master=master,
        )
    except BaseException:
        # No process started, so nothing else can read or close the master:
        # both ends of the PTY belong to this failed launch.
        with suppress(OSError):
            os.close(master)
        raise
    finally:
        # The child holds the only other copy of the slave. The parent's copy
        # must close on every path, or the reader never sees EOF and repeated
        # captures accumulate devices and blocked reader threads.
        with suppress(OSError):
            os.close(slave)
    return capture


def group_members(pgid: int) -> list[int] | None:
    """Live members of `pgid`, or None when the platform cannot report them.

    Zombies are excluded: they have already terminated and only wait for a
    reaper. A malformed, undecodable or empty snapshot fails the whole scan, so
    a parser change or a blank platform response cannot silently report an
    empty group.
    """
    try:
        result = subprocess.run(
            ["ps", "-A", "-o", "pid=", "-o", "pgid=", "-o", "stat="],
            capture_output=True,
            text=True,
            timeout=2,
        )
    except (OSError, subprocess.SubprocessError, UnicodeDecodeError, ValueError):
        return None
    if result.returncode != 0:
        return None
    if not result.stdout.strip():
        return None
    members: list[int] = []
    records = 0
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        fields = line.split()
        if len(fields) != 3:
            return None
        try:
            pid, group = int(fields[0]), int(fields[1])
        except ValueError:
            return None
        records += 1
        if group == pgid and not fields[2].startswith("Z"):
            members.append(pid)
    return members if records else None


def anchor_owns_group(capture: CaptureProcess) -> bool:
    """True while the anchor is an unreaped child leading `pgid`.

    `poll()` reaps the anchor, so a returned status means the group can no
    longer be attributed; callers then report failure instead of signaling.
    """
    if capture.anchor.poll() is not None:
        return False
    try:
        return os.getpgid(capture.anchor.pid) == capture.pgid == capture.anchor.pid
    except OSError:
        return False


def send_anchor_command(capture: CaptureProcess, command: bytes) -> bool:
    """Send one cleanup command, but only while the anchor still owns the group."""
    if not anchor_owns_group(capture):
        return False
    try:
        os.write(capture.control, command)
        return True
    except OSError:
        return False


@dataclass
class CleanupResult:
    ok: bool
    escalated: bool
    detail: str


def wait_group_settled(
    capture: CaptureProcess,
    timeout: float,
    scans: int = 1,
) -> tuple[bool, list[int] | None]:
    """Wait until no member other than the anchor remains.

    Returns `(settled, survivors)`. `survivors is None` means membership could
    not be verified, which never counts as settled.
    """
    deadline = time.monotonic() + timeout
    clean = 0
    survivors: list[int] = []
    while True:
        members = group_members(capture.pgid)
        if members is None:
            return False, None
        survivors = [pid for pid in members if pid != capture.anchor.pid]
        if survivors:
            clean = 0
        else:
            clean += 1
            if clean >= scans:
                return True, survivors
        if time.monotonic() >= deadline:
            return False, survivors
        time.sleep(POLL_INTERVAL)


def stop_anchor(capture: CaptureProcess) -> bool:
    """Wait for the anchor to exit after its own final sweep.

    A timeout fails closed instead of signaling the PID: once the anchor may
    have been reaped, that number can belong to an unrelated process, and the
    fixture is safer preserved than removed on an unverified group.
    """
    try:
        capture.anchor.wait(timeout=TERM_TIMEOUT)
        return True
    except subprocess.TimeoutExpired:
        return False


def confirm_group_empty(pgid: int) -> list[int] | None:
    """Membership of `pgid` after the anchor has exited, or None if unverifiable.

    `[]` means the group is provably empty: the anchor is reaped, so nothing in
    the group can be signaled any more and this scan is proof rather than
    cleanup. A non-empty result or an unusable snapshot is never success.
    """
    deadline = time.monotonic() + KILL_TIMEOUT
    clean = 0
    while True:
        members = group_members(pgid)
        if members is None:
            return None
        if members:
            return members
        clean += 1
        if clean >= SETTLED_SCANS:
            return []
        if time.monotonic() >= deadline:
            return None
        time.sleep(POLL_INTERVAL)


def stop_capture(capture: CaptureProcess) -> CleanupResult:
    """Stop the capture's owned process group.

    SIGTERM is cooperative; a bounded wait and then a group-wide SIGKILL cover a
    leader or descendant that ignores it. The SIGKILL sweep is sent
    unconditionally after the SIGTERM phase, so `escalated` distinguishes a
    timed-out SIGTERM phase from a sweep that was not needed. Both signals are
    sent by the anchor from inside the group, so the group cannot be a reused
    identifier. The fixture is only safe to remove after the anchor has exited
    and a fresh scan proves the group empty.
    """
    if not anchor_owns_group(capture):
        return CleanupResult(False, False, "capture process-group owner is not verifiable")
    if not send_anchor_command(capture, b"t"):
        return CleanupResult(False, False, "cleanup command channel failed before SIGTERM")
    settled, _ = wait_group_settled(capture, TERM_TIMEOUT)
    escalated = not settled
    if not send_anchor_command(capture, b"k"):
        return CleanupResult(False, escalated, "cleanup command channel failed before SIGKILL")
    settled, survivors = wait_group_settled(capture, KILL_TIMEOUT, SETTLED_SCANS)
    if not settled:
        detail = ("owned process-group membership could not be verified"
                  if survivors is None
                  else f"owned processes survived cleanup: {sorted(survivors)}")
        return CleanupResult(False, escalated, detail)
    if not stop_anchor(capture):
        return CleanupResult(False, escalated, "session anchor did not exit after cleanup")
    # The anchor is reaped, so the scans above are hindsight. A late fork or a
    # member that only became visible after the anchor exited would otherwise be
    # missed; require a fresh bounded scan of the now-unowned group.
    remaining = confirm_group_empty(capture.pgid)
    if remaining is None:
        return CleanupResult(False, escalated, "owned process-group membership could not be verified after the anchor exited")
    if remaining:
        return CleanupResult(False, escalated, f"owned processes remained after the anchor exited: {sorted(remaining)}")
    detail = ("SIGTERM phase timed out; SIGKILL sweep stopped the group"
              if escalated
              else "SIGTERM settled the group; final SIGKILL sweep sent")
    return CleanupResult(True, escalated, detail)


def cleanup_capture(workspace: Path, capture: CaptureProcess | None, *, remove_fixture: bool = True, close_master: bool = True) -> CleanupResult:
    """Stop the capture's processes, then remove its fixture.

    The fixture is deleted only after the owned group has verifiably settled and
    the anchor has exited. Any failure, including unverifiable membership, keeps
    the fixture and reports its path. `capture is None` means no process ever
    started, so the fixture is safe to remove immediately.
    """
    result = CleanupResult(True, False, "no capture process started")
    if capture is not None:
        try:
            result = stop_capture(capture)
        except Exception as error:  # noqa: BLE001 - cleanup reports instead of escaping
            result = CleanupResult(False, False, f"capture stop failed: {error}")
        finally:
            # Closing the channel is itself the anchor's EOF fail-safe, so this
            # runs even when stopping raised and must not be skipped.
            with suppress(OSError):
                os.close(capture.control)
            if close_master and capture.master is not None:
                with suppress(OSError):
                    os.close(capture.master)
    if not result.ok:
        raise RuntimeError(
            f"ui-smoke cleanup failed: {result.detail}; fixture preserved at {workspace}"
        )
    if not remove_fixture:
        return result
    try:
        shutil.rmtree(workspace)
    except OSError as error:
        raise RuntimeError(
            f"ui-smoke stopped the capture but could not remove its fixture {workspace}: {error}"
        ) from error
    return result


def reader(master: int, stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            if not select.select([master], [], [], 0.1)[0] or stop.is_set():
                continue
            if not os.read(master, 4096):
                break
        except BlockingIOError:
            continue
        except OSError:
            break


def retire_reader(thread: threading.Thread | None, stop: threading.Event) -> bool:
    stop.set()
    if thread is None or thread.ident is None:
        return True
    thread.join(timeout=2)
    return not thread.is_alive()


def send(master: int, text: str, *, cancel: threading.Event | None = None) -> None:
    # Other UI drivers share this helper without a capture cancellation event.
    cancel = cancel if cancel is not None else threading.Event()
    remaining = memoryview(text.encode())
    deadline = time.monotonic() + 5
    was_blocking = os.get_blocking(master)
    if was_blocking:
        os.set_blocking(master, False)
    try:
        while remaining:
            check_cancel(cancel)
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise TimeoutError("Pi PTY write timed out")
            if not select.select([], [master], [], min(seconds, 0.1))[1]:
                continue
            check_cancel(cancel)
            try:
                written = os.write(master, remaining)
            except BlockingIOError:
                continue
            if written <= 0:
                raise RuntimeError("Pi PTY write made no progress")
            remaining = remaining[written:]
    finally:
        if was_blocking:
            os.set_blocking(master, True)

def wait_for_output(path: Path, timeout: float = 5.5, *, cancel: threading.Event) -> None:
    deadline = time.monotonic() + timeout
    while True:
        check_cancel(cancel)
        if path.exists() and path.stat().st_size > 0:
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise AssertionError(f"missing or empty capture output: {path}")
        pause(cancel, min(remaining, 0.1))


def wait_for_session_ready(path: Path, size: tuple[int, int], *, cancel: threading.Event) -> None:
    # The first Pi frame may precede extension session_start. Its footer is
    # not sufficient: wait for Bifrost's session status before sending input.
    deadline = time.monotonic() + 25.0
    while True:
        check_cancel(cancel)
        if path.is_file():
            screen = Screen(*size)
            screen.parse(path.read_text(errors="ignore"))
            if any("Bifrost ·" in line for line in screen.lines()):
                return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Pi session did not become ready: {path}")
        pause(cancel, min(remaining, 0.1))


def wait_stable(path: Path, timeout: float = 8.0, stable_for: float = 0.6, *, cancel: threading.Event) -> None:
    last_size = -1
    last_change = time.monotonic()
    start = time.monotonic()
    while time.monotonic() - start < timeout:
        check_cancel(cancel)
        size = path.stat().st_size if path.exists() else 0
        if size != last_size:
            last_size = size
            last_change = time.monotonic()
        elif time.monotonic() - last_change >= stable_for:
            return
        pause(cancel, 0.1)
    raise TimeoutError(f"log not stable: {path}")


def configure_codex_capture(workspace: Path, agent_dir: Path, port: int) -> Path:
    origin = f"http://127.0.0.1:{port}"
    token_payload = json.dumps({"https://api.openai.com/auth": {"chatgpt_account_id": "fixture-account"}})
    token = "e30." + base64.urlsafe_b64encode(token_payload.encode()).decode().rstrip("=") + ".fixture"
    models_path = agent_dir / "models.json"
    models = json.loads(models_path.read_text())
    models["providers"]["openai-codex"] = {
        "baseUrl": "https://chatgpt.com/backend-api", "api": "openai-codex-responses", "apiKey": token,
        "models": [{"id": "gpt-5.1-codex-mini", "reasoning": False}],
    }
    models_path.write_text(json.dumps(models))
    (agent_dir / "settings.json").write_text(json.dumps({
        "theme": "light", "transport": "sse", "retry": {"enabled": False},
        "cacheWarming": "off", "compaction": {"enabled": False},
    }))
    subprocess.run(["node", str(ROOT / "tests/fixtures/codex-allowance-tui.mjs"), str(workspace), origin, str(ROOT)],
                   cwd=str(ROOT), check=True, timeout=20)
    return workspace / "fixture-extension.ts"


def allowance_capture_frame(log_path: Path, size: tuple[int, int], name: str, required: tuple[str, ...], cancel: threading.Event, *, absent: tuple[str, ...] = (), screenshot: bool = True) -> str:
    deadline = time.monotonic() + 8.0
    while True:
        check_cancel(cancel)
        screen = Screen(*size)
        screen.parse(log_path.read_text(errors="ignore"))
        lines = screen.lines()
        frame_text = " ".join(" ".join(lines).split())
        if "Bifrost inspect" in required:
            lines = [line.split("│")[1] for line in lines if line.count("│") >= 2]
        text = " ".join(" ".join(lines).split())
        if (all(value in text for value in required) and not any(value in frame_text for value in absent)) or time.monotonic() >= deadline:
            break
        pause(cancel, 0.1)
    for value in required:
        if value not in text:
            raise AssertionError(f"{name}: missing {value!r}: {text}")
    for value in absent:
        if value in frame_text:
            raise AssertionError(f"{name}: obsolete {value!r}: {frame_text}")
    (OUT / f"{name}.txt").write_text("\n".join(screen.lines()) + "\n")
    if screenshot:
        screen.draw(OUT / f"{name}.png")
    return text


def verify_allowance_usage(workspace: Path, cancel: threading.Event, expected: int = 1) -> None:
    path = workspace / "fixture-usage.jsonl"
    wait_for_output(path, cancel=cancel)
    requests = [json.loads(line) for line in path.read_text().splitlines()]
    if requests != [{"method": "GET", "path": "/backend-api/wham/usage"}] * expected:
        raise AssertionError(f"expected {expected} read-only usage GET(s), got {requests}")


def assert_allowance_inspect_reasons(text: str) -> None:
    text = " ".join(text.replace("│", " ").split())
    if "general · pressure: Allowance pressure." not in text or "quick · healthy: Above threshold." not in text:
        raise AssertionError(f"inspection lost independent allowance rule state: {text}")


def allowance_inspection(master: int, workspace: Path, cancel: threading.Event) -> tuple[dict[str, Any], str]:
    json_path = workspace / "fixture-inspect.json"
    plain_path = workspace / "fixture-inspect.txt"
    json_path.unlink(missing_ok=True)
    plain_path.unlink(missing_ok=True)
    send(master, "/fixture-inspect\r", cancel=cancel)
    wait_for_output(json_path, cancel=cancel)
    wait_for_output(plain_path, cancel=cancel)
    return json.loads(json_path.read_text()), plain_path.read_text()


def wait_for_allowance_state(master: int, workspace: Path, expected: str, cancel: threading.Event) -> dict[str, Any]:
    deadline = time.monotonic() + 8.0
    while True:
        report, _plain = allowance_inspection(master, workspace, cancel)
        if any(rule["tier"] == "general" and rule["state"] == expected for rule in report["economics"]["dimout"]["rules"]):
            return report
        if time.monotonic() >= deadline:
            raise AssertionError(f"automatic allowance did not become {expected}: {report['economics']}")
        pause(cancel, 0.1)


def capture_allowance_recovery(master: int, log_path: Path, workspace: Path, port: int, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    send(master, "\x1b", cancel=cancel)
    pause(cancel, 0.5)
    with closing(HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
        connection.request("POST", "/_allowance?usedPercent=10")
        response = connection.getresponse()
        if response.status != 200 or json.loads(response.read()) != {"usedPercent": 10}:
            raise AssertionError("healthy allowance fixture was not installed")
    # Cross provider spacing while the previously shown pressure widget is still live.
    send(master, "/fixture-ready-refresh\r", cancel=cancel)
    pause(cancel, 0.3)
    verify_allowance_usage(workspace, cancel)
    before = fake_stats(port)["attempts"]
    send(master, "allowance fixture turn 5\r", cancel=cancel)
    wait_for_model_attempts(port, before, ("gpt-5.1-codex-mini",), cancel=cancel)
    report = wait_for_allowance_state(master, workspace, "healthy", cancel)
    states = {rule["tier"]: rule["state"] for rule in report["economics"]["dimout"]["rules"]}
    witness_path = workspace / "fixture-recovery.json"
    wait_for_output(witness_path, cancel=cancel)
    witness = json.loads(witness_path.read_text())
    if witness.get("healthyResponseWithLiveWidget") is not True or min(witness["remainingWidgetMs"], witness["remainingRealMs"]) <= 8000:
        raise AssertionError(f"healthy recovery was not observed before widget expiry: {witness}")
    shutil.copyfile(witness_path, OUT / f"{prefix}-recovery-witness.json")
    shutil.copyfile(workspace / "fixture-inspect.json", OUT / f"{prefix}-healthy.json")
    if states != {"general": "healthy", "quick": "healthy"}:
        raise AssertionError(f"automatic pressure did not recover: {report['economics']}")
    verify_allowance_usage(workspace, cancel, 2)
    allowance_capture_frame(log_path, size, f"{prefix}-healthy", ("fixture allowance answer 5",), cancel,
        absent=("Bifrost · Allowance pressure", "20% left · 5h"))
    send(master, "/bifrost inspect\r", cancel=cancel)
    pause(cancel, 0.5)
    send(master, "jj\r", cancel=cancel)
    pause(cancel, 0.3)
    send(master, "jjjj\r", cancel=cancel)
    allowance_capture_frame(log_path, size, f"{prefix}-healthy-inspect", ("Bifrost inspect", "general · healthy: Above threshold."), cancel,
        absent=("Bifrost · Allowance pressure", "general · pressure"))
    send(master, "\x1b", cancel=cancel)
    pause(cancel, 0.5)


def capture_unsupported_binding(master: int, log_path: Path, workspace: Path, agent_dir: Path, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    models_path = agent_dir / "models.json"
    models = json.loads(models_path.read_text())
    models["providers"]["openai-codex"]["baseUrl"] = "https://unsupported.invalid/backend-api"
    models_path.write_text(json.dumps(models))
    config_path = workspace / "bifrost.json"
    config = json.loads(config_path.read_text())
    config["models"]["secondary"] = config["models"]["general"]
    config["economics"]["dimout"]["tiers"]["secondary"] = config["economics"]["dimout"]["tiers"]["general"]
    config_path.write_text(json.dumps(config))
    send(master, "/fixture-reload-models\r", cancel=cancel)
    allowance_capture_frame(log_path, size, f"{prefix}-unsupported-binding",
        ("Dimout protection inactive for general, secondary", "Automatic acquisition is unsupported for this binding.",
         "configure manual allowance facts.", "Normal routing continues."), cancel,
        absent=("Bifrost · Allowance pressure",))
    report, _plain = allowance_inspection(master, workspace, cancel)
    reasons = {rule["tier"]: rule.get("acquisitionReason") for rule in report["economics"]["dimout"]["rules"]}
    if reasons.get("general") != "allowance.unsupported_binding" or reasons.get("secondary") != "allowance.unsupported_binding":
        raise AssertionError(f"expected unsupported native Codex binding: {reasons}")
    notices = [json.loads(line) for line in (workspace / "fixture-notices.jsonl").read_text().splitlines()]
    grouped = [entry for entry in notices if entry.get("title", "").startswith("Dimout protection inactive for general, secondary")]
    if len(grouped) != 1 or grouped[0].get("entryType") != "bifrost-notice":
        raise AssertionError(f"expected one persistent native grouped entry: {notices}")
    verify_allowance_usage(workspace, cancel, 2)
    for source, suffix in (("fixture-inspect.json", "unsupported-binding.json"), ("fixture-notices.jsonl", "notices.jsonl"), ("fixture-usage.jsonl", "usage.jsonl")):
        shutil.copyfile(workspace / source, OUT / f"{prefix}-{suffix}")


def qualify_automatic_allowance(master: int, log_path: Path, workspace: Path, agent_dir: Path, port: int, size: tuple[int, int], cancel: threading.Event) -> None:
    prefix = "dimout-automatic" if size[0] == 60 else "dimout-automatic-wide"
    config_path = workspace / "bifrost.json"
    config_bytes = config_path.read_bytes()
    model = "gpt-5.1-codex-mini"
    wait_for_allowance_state(master, workspace, "pressure", cancel)
    send(master, "/fixture-pressure-clock\r", cancel=cancel)
    pause(cancel, 0.3)
    for attempt in range(1, 5):
        before = fake_stats(port)["attempts"]
        send(master, f"allowance fixture turn {attempt}\r", cancel=cancel)
        wait_for_model_attempts(port, before, (model,), cancel=cancel)
        pause(cancel, 1.5)
        if attempt == 1:
            verify_allowance_usage(workspace, cancel)
            allowance_capture_frame(log_path, size, f"{prefix}-acquired",
                ("fixture allowance answer 1", "Bifrost · Allowance pressure", "20% left · 5h"), cancel)
        if attempt == 4:
            allowance_capture_frame(log_path, size, f"{prefix}-steady",
                ("Bifrost · Allowance pressure", "20% left · 5h", "Dimout did not change selection.", "preview alternative models."), cancel)
    verify_allowance_usage(workspace, cancel)
    # Same session, no reload. Real UI notify calls are recorded by the fixture
    # without replacing their native presentation.
    notice_path = workspace / "fixture-notices.jsonl"
    notices = [json.loads(line)["message"] for line in notice_path.read_text().splitlines()] if notice_path.exists() else []
    if any("Dimout protection inactive" in message for message in notices):
        raise AssertionError(f"unexpected temporary inactivity notification: {notices}")
    routes = [entry["model"] for entry in fake_stats(port)["stats"] if entry["kind"] == "generation"]
    if routes != [model] * 4 or config_path.read_bytes() != config_bytes:
        raise AssertionError(f"observe changed routing or configuration: {routes}")
    report, plain = allowance_inspection(master, workspace, cancel)
    json_path = workspace / "fixture-inspect.json"
    plain_path = workspace / "fixture-inspect.txt"
    rules = {rule["tier"]: rule for rule in report["economics"]["dimout"]["rules"]}
    if (rules["general"]["state"], rules["quick"]["state"]) != ("pressure", "healthy"):
        raise AssertionError(f"unexpected active allowance inspection: {rules}")
    assert_allowance_inspect_reasons(plain)
    shutil.copyfile(workspace / "fixture-usage.jsonl", OUT / f"{prefix}-usage.jsonl")
    shutil.copyfile(json_path, OUT / f"{prefix}-inspect.json")
    shutil.copyfile(plain_path, OUT / f"{prefix}-inspect-plain.txt")
    send(master, "/bifrost inspect\r", cancel=cancel)
    pause(cancel, 1.0)
    send(master, "jj\r", cancel=cancel)
    pause(cancel, 0.5)
    send(master, "jjjj\r", cancel=cancel)
    pause(cancel, 0.5)
    allowance_capture_frame(log_path, size, f"{prefix}-inspect",
        ("Bifrost inspect", "general · pressure: Allowance pressure."), cancel)
    # Move from the Economics parent to Dimout, general, then quick.
    # Page Down jumps to the final diagnostic and clips the healthy row.
    for _ in range(3):
        send(master, "j", cancel=cancel)
        pause(cancel, 0.2)
    second = allowance_capture_frame(log_path, size, f"{prefix}-inspect-scrolled",
        ("Bifrost inspect", "general · pressure", "quick · healthy"), cancel)
    assert_allowance_inspect_reasons(second)
    capture_allowance_recovery(master, log_path, workspace, port, size, prefix, cancel)
    if config_path.read_bytes() != config_bytes:
        raise AssertionError("healthy refresh must not rewrite configuration")
    capture_unsupported_binding(master, log_path, workspace, agent_dir, size, prefix, cancel)
    routes = [entry["model"] for entry in fake_stats(port)["stats"] if entry["kind"] == "generation"]
    if routes != [model] * 5:
        raise AssertionError(f"recovery or unsupported binding changed dispatch: {routes}")


def context_status(master: int, log_path: Path, size: tuple[int, int], name: str, required: tuple[str, ...], cancel: threading.Event) -> None:
    send(master, "/bifrost classifier status\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    allowance_capture_frame(log_path, size, name, ("Bifrost · classifier status", *required), cancel)


def context_turn(master: int, log_path: Path, port: int, prompt: str, cancel: threading.Event) -> None:
    before = fake_stats(port)["attempts"]
    send(master, prompt + "\r", cancel=cancel)
    wait_for_model_attempts(port, before, ("healthy",), cancel=cancel)
    wait_stable(log_path, cancel=cancel)


def focus_context_row(master: int, log_path: Path, size: tuple[int, int], label: str, cancel: threading.Event) -> None:
    for _ in range(28):
        screen = Screen(*size)
        screen.parse(log_path.read_text(errors="ignore"))
        if any("›" in line and label in line for line in screen.lines()):
            return
        send(master, "j", cancel=cancel)
        pause(cancel, 0.15)
    raise AssertionError(f"context Inspect row not reachable: {label}")


def context_inspect(master: int, log_path: Path, size: tuple[int, int], prefix: str, cancel: threading.Event, expected_max: int | None = None) -> None:
    send(master, "/bifrost inspect\r", cancel=cancel)
    pause(cancel, 0.5)
    send(master, "\r", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-inspect", (
        "Bifrost inspect", "Conversation context: Eligible on Auto", "Last context decision: History delegated",
    ), cancel)
    focus_context_row(master, log_path, size, "Conversation context:", cancel)
    send(master, "\r", cancel=cancel)
    details = ("Bifrost inspect", "availability: eligible")
    if expected_max is not None:
        details += (f"maxExchanges: {expected_max}",)
    allowance_capture_frame(log_path, size, prefix + "-context-expanded", details, cancel)
    send(master, "h", cancel=cancel)
    focus_context_row(master, log_path, size, "Last context decision:", cancel)
    send(master, "\r", cancel=cancel)
    pause(cancel, 0.3)
    send(master, "\x1b[6~", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-decision-scrolled", ("Bifrost inspect", "Esc close"), cancel)
    send(master, "\x1b", cancel=cancel)
    pause(cancel, 0.5)
    screen = Screen(*size)
    screen.parse(log_path.read_text(errors="ignore"))
    if "Bifrost inspect" in " ".join(screen.lines()):
        raise AssertionError("context Inspect did not close")


def verify_invalid_system_one_requests(port: int) -> None:
    before = fake_stats(port)
    for body in ("{", "{}", '{"model":"fixture-jev","state":null}', '{"model":"fixture-jev","state":[]}'):
        with closing(HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
            connection.request("POST", "/v1/systemone", body, {"Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 400:
                raise AssertionError(f"invalid System One input returned {response.status}")
            response.read()
    if fake_stats(port) != before:
        raise AssertionError("invalid System One requests changed provider stats")


def qualify_direct_history_ui(master: int, log_path: Path, port: int, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    for index in range(1, 5):
        context_turn(master, log_path, port, f"ui history turn {index}", cancel)
    context_status(master, log_path, size, prefix + "-eligible", ("Eligible on Auto", "up to 2 settled exchanges"), cancel)
    records = fake_stats(port)["stats"]
    classifiers = [entry for entry in records if entry["kind"] == "classifier"]
    generations = [entry for entry in records if entry["kind"] == "generation"]
    if len(classifiers) != 4 or len(generations) != 4:
        raise AssertionError("direct history requires exactly four classifications and generations")
    if [entry.get("historyIncluded") for entry in classifiers] != [False, True, True, True]:
        raise AssertionError("direct history was not sent on each settled follow-up")
    if classifiers[-1].get("syntheticHistoryMatches") is not True:
        raise AssertionError("direct history did not contain the newest two synthetic exchanges")
    context_inspect(master, log_path, size, prefix, cancel, expected_max=2)


def qualify_context_ui(master: int, log_path: Path, workspace: Path, agent_dir: Path, port: int, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    verify_invalid_system_one_requests(port)
    send(master, "/bifrost pin\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    send(master, "/bifrost on\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    context_status(master, log_path, size, prefix + "-pinned", ("inactive:", "/bifrost unpin", "then select Auto"), cancel)
    send(master, "/bifrost unpin\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    send(master, "/model bifrost/auto\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    context_status(master, log_path, size, prefix + "-unknown", ("unknown:", "complete an Auto user turn"), cancel)
    context_turn(master, log_path, port, "d04 first", cancel)
    context_turn(master, log_path, port, "d04 follow-up", cancel)
    context_status(master, log_path, size, prefix + "-eligible", ("Eligible on Auto", "History delegated; classifier success"), cancel)
    records = [entry for entry in fake_stats(port)["stats"] if entry["kind"] == "classifier"]
    if [entry.get("historyIncluded") for entry in records] != [False, True]:
        raise AssertionError("UI journey did not send one settled exchange on the follow-up")
    context_inspect(master, log_path, size, prefix, cancel)

    before = fake_stats(port)["attempts"]
    send(master, "d04 hold\r", cancel=cancel)
    wait_for_model_attempts(port, before, ("fixture-jev",), cancel=cancel)
    send(master, "\x1b", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    after_abort = fake_stats(port)
    if after_abort["attempts"].get("healthy") != before.get("healthy"):
        raise AssertionError("aborted context classifier dispatched generation")
    held = [entry for entry in after_abort["stats"] if entry["model"] == "fixture-jev"][-1]
    if not held.get("clientClosed") or held.get("completed"):
        raise AssertionError("held classifier transport was not cancelled")
    send(master, "/bifrost reload\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    context_status(master, log_path, size, prefix + "-aborted", ("Historical:", "classifier aborted"), cancel)
    send(master, "/bifrost inspect\r", cancel=cancel)
    pause(cancel, 0.5)
    send(master, "\r", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-aborted-inspect",
        ("Bifrost inspect", "Last context decision: Historical:"), cancel)
    send(master, "\x1b", cancel=cancel)
    pause(cancel, 0.5)
    context_turn(master, log_path, port, "d04 recovery", cancel)
    context_turn(master, log_path, port, "d04 recovered follow-up", cancel)
    context_status(master, log_path, size, prefix + "-recovered", ("Eligible on Auto", "History delegated; classifier success"), cancel)

    config_path = agent_dir / "bifrost.json"
    config = json.loads(config_path.read_text())
    config["classifier"]["piNative"]["model"] = "fixture-opaque/fixture-jev"
    config_path.write_text(json.dumps(config) + "\n")
    send(master, "/bifrost reload\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    context_turn(master, log_path, port, "d04 opaque first", cancel)
    context_turn(master, log_path, port, "d04 opaque follow-up", cancel)
    context_status(master, log_path, size, prefix + "-unsupported", ("inactive:", "select a qualified native adapter"), cancel)
    send(master, "/bifrost inspect\r", cancel=cancel)
    pause(cancel, 0.5)
    send(master, "\r", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-unsupported-inspect",
        ("Bifrost inspect", "Conversation context: Configured on; inactive:"), cancel)
    send(master, "\x1b", cancel=cancel)
    wait_stable(log_path, cancel=cancel)
    screen = Screen(*size)
    screen.parse(log_path.read_text(errors="ignore"))
    if "Bifrost inspect" in " ".join(screen.lines()):
        raise AssertionError("opaque adapter Inspect did not close")
    if (workspace / "opaque-classifier-calls.txt").read_text().splitlines() != ["prompt-only", "prompt-only"]:
        raise AssertionError("opaque adapter UI journey did not stay prompt-only")
    qualify_d05_context_ui(master, log_path, config_path, port, size, prefix, cancel)

 
def select_context_recipient(master: int, log_path: Path, config_path: Path, model: str | None, cancel: threading.Event) -> None:
    config = json.loads(config_path.read_text())
    native = config["classifier"]["piNative"]
    if model is None:
        native.pop("model", None)
    else:
        native["model"] = model
    config_path.write_text(json.dumps(config) + "\n")
    send(master, "/bifrost reload\r", cancel=cancel)
    wait_stable(log_path, cancel=cancel)


def qualify_d05_context_ui(master: int, log_path: Path, config_path: Path, port: int, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    select_context_recipient(master, log_path, config_path, None, cancel)
    context_status(master, log_path, size, prefix + "-floating", ("select a native classifier model",), cancel)
    select_context_recipient(master, log_path, config_path, "cloudflare-workers-ai/fixture-jev", cancel)
    context_status(master, log_path, size, prefix + "-missing", ("Not ready", "complete an Auto user turn"), cancel)
    before = len([entry for entry in fake_stats(port)["stats"] if entry["kind"] == "classifier"])
    context_turn(master, log_path, port, "d05 cloudflare first", cancel)
    context_turn(master, log_path, port, "d05 cloudflare next", cancel)
    context_status(master, log_path, size, prefix + "-cloudflare", ("cloudflare-workers-ai/fixture-jev", "History delegated; classifier success"), cancel)
    context_inspect(master, log_path, size, prefix + "-cloudflare", cancel)
    records = [entry for entry in fake_stats(port)["stats"] if entry["kind"] == "classifier"][before:]
    if [entry.get("historyIncluded") for entry in records] != [False, True]:
        raise AssertionError("Cloudflare UI journey must send exactly one settled exchange")
    qualify_decisions_recovery(master, log_path, config_path, port, size, prefix, cancel)


def qualify_decisions_recovery(master: int, log_path: Path, config_path: Path, port: int, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    select_context_recipient(master, log_path, config_path, "openai/fixture-jev", cancel)
    context_turn(master, log_path, port, "d05 decisions witness", cancel)
    before = fake_stats(port)["attempts"].get("fixture-jev", 0)
    context_turn(master, log_path, port, "d05 gateway failure", cancel)
    if fake_stats(port)["attempts"].get("fixture-jev", 0) != before + 1:
        raise AssertionError("Decisions 504 must not retry")
    context_status(master, log_path, size, prefix + "-decisions-failure", ("openai/fixture-jev", "classifier network"), cancel)
    send(master, "/bifrost inspect\r", cancel=cancel)
    pause(cancel, 0.5)
    send(master, "\r", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-decisions-failure-inspect", ("Bifrost inspect", "Last context decision:"), cancel)
    send(master, "\x1b", cancel=cancel)
    pause(cancel, 0.5)
    context_turn(master, log_path, port, "d05 decisions recovery", cancel)
    context_status(master, log_path, size, prefix + "-decisions-recovery", ("openai/fixture-jev", "classifier success"), cancel)


def set_classifier_diagnostic_mode(port: int, mode: str) -> None:
    with closing(HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
        connection.request("POST", f"/_classifier-diagnostic/{mode}")
        response = connection.getresponse()
        if response.status != 200 or json.loads(response.read()).get("mode") != mode:
            raise AssertionError(f"diagnostic receiver did not select {mode}")


def close_classifier_diagnostic(master: int, log_path: Path, size: tuple[int, int], prefix: str, cancel: threading.Event, key: str = "\x1b") -> None:
    send(master, key, cancel=cancel)
    allowance_capture_frame(log_path, size, prefix, ("(bifrost) auto",), cancel, absent=("Classifier test", "esc close"), screenshot=False)


def qualify_classifier_test_recovery(master: int, log_path: Path, port: int, size: tuple[int, int], prefix: str, cancel: threading.Event) -> None:
    # The initial successful narrow capture is already saved. Exercise the
    # actual viewer and receiver in the same Pi terminal, not a renderer stub.
    close_classifier_diagnostic(master, log_path, size, prefix + "-initial-closed", cancel)
    failures = (("low-confidence", "low_confidence"), ("timeout", "timeout"), ("auth", "auth"))
    for mode, reason in failures:
        set_classifier_diagnostic_mode(port, mode)
        start = len(fake_stats(port)["stats"])
        send(master, "/bifrost classifier test context\r", cancel=cancel)
        allowance_capture_frame(log_path, size, f"{prefix}-{mode}",
            ("Classifier test", "Rejected:", f"reason: {reason}", "final result: unclassified"), cancel, screenshot=mode == "low-confidence")
        send(master, "\x1b[6~", cancel=cancel)
        bottom = allowance_capture_frame(log_path, size, f"{prefix}-{mode}-scrolled",
            ("Classifier test", "budgets (configured):", "usage: unknown (not observed)", "classifier fallback: none"), cancel, screenshot=mode == "low-confidence")
        if "fallback disabled" not in " ".join(bottom.replace("│", " ").split()):
            raise AssertionError(f"{mode}: effective contextual fallback must be disabled")
        records = fake_stats(port)["stats"][start:]
        if len(records) != 1 or records[0]["kind"] != "classifier" or not records[0].get("historyIncluded"):
            raise AssertionError(f"{mode}: expected one synthetic contextual send and no fallback/generation: {records}")
        close_classifier_diagnostic(master, log_path, size, f"{prefix}-{mode}-closed", cancel)
    set_classifier_diagnostic_mode(port, "success")
    start = len(fake_stats(port)["stats"])
    send(master, "/bifrost classifier test context\r", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-recovered", ("Classifier test", "Accepted:", "history: included"), cancel, screenshot=False)
    close_classifier_diagnostic(master, log_path, size, prefix + "-cancelled", cancel, "\x03")
    send(master, "/bifrost classifier test context\r", cancel=cancel)
    allowance_capture_frame(log_path, size, prefix + "-after-cancel", ("Classifier test", "Accepted:", "history: included"), cancel)
    records = fake_stats(port)["stats"][start:]
    if len(records) != 2 or any(record["kind"] != "classifier" or not record.get("historyIncluded") for record in records):
        raise AssertionError(f"recovery/cancellation must permit two fresh contextual sends only: {records}")


def capture(
    name: str,
    enabled: bool,
    actions: Iterable[tuple[float, str]] = (),
    config_override: dict[str, object] | None = None,
    model_inventory: Iterable[str] = (),
    reload_invalid_economics: bool = False,
    fresh_install: bool = False,
    launch_auto: bool = False,
    only_models: Iterable[str] | None = None,
    runtime_state_override: str | None = None,
    enable_tools: bool = False,
    size: tuple[int, int] = (WIDTH, HEIGHT),
    *,
    cancel: threading.Event | None = None,
) -> Path:
    cancel = cancel if cancel is not None else threading.Event()
    check_cancel(cancel)
    OUT.mkdir(parents=True, exist_ok=True)
    log_path = OUT / f"{name}.ansi.log"
    png_path = OUT / f"{name}.png"
    txt_path = OUT / f"{name}.txt"
    expected = capture_outputs(name)
    for path in expected:
        path.unlink(missing_ok=True)

    workspace = Path(tempfile.mkdtemp(prefix="ui-smoke-"))
    home = workspace / "isolated-home"
    stop = threading.Event()
    reader_thread: threading.Thread | None = None
    capture: CaptureProcess | None = None
    fake_process: subprocess.Popen[bytes] | None = None
    fake_port: int | None = None
    native_cancel = False
    launch_pending = False
    provider_pending = False
    # One cleanup-protected scope: once spawn_pi returns, `capture` owns the
    # group and every later failure, including the reader thread start, runs
    # through the same verified cleanup before the fixture is removed.
    try:
        provider_pending = True
        fake_process, fake_port = start_fake_provider(workspace, cancel)
        provider_pending = False
        check_cancel(cancel)
        if runtime_state_override is not None:
            state_path = workspace / ".pi" / "bifrost-state.json"
            state_path.parent.mkdir(parents=True, exist_ok=True)
            state_path.write_text(runtime_state_override)
        if not fresh_install:
            config = json.loads((ROOT / "bifrost.json").read_text())
            config["enabled"] = enabled
            config["default"] = "general"
            config["models"] = {"general": ["fake/healthy"]}
            config["classifier"] = {"enabled": False, "backend": "prompt"}
            if config_override:
                config.update(config_override)
            config_path = (home / ".pi" / "agent" / "bifrost.json" if name.startswith(("d04-context-", "classifier-test-context", "direct-context-"))
                           else workspace / ".pi" / "bifrost.json"
                           if name in ("init-refresh", "classifier-select-provider", "classifier-clear-pin")
                           else workspace / "bifrost.json")
            config_path.parent.mkdir(parents=True, exist_ok=True)
            config_path.write_text(json.dumps(config, indent=2) + "\n")
        agent_dir = home / ".pi" / "agent"
        native_retry = name in ("native-failover-success", "native-failover-exhausted", "native-failover-cancelled")
        native_cancel = name == "native-failover-cancelled"
        write_agent_fixture(agent_dir, fake_port, model_inventory, only_models, name in ("allowance-recovery", "native-failover-success", "native-failover-cancelled"))
        automatic_allowance = name in ("dimout-automatic-recovery", "dimout-automatic-recovery-wide")
        extension = configure_codex_capture(workspace, agent_dir, fake_port) if automatic_allowance else ROOT
        if native_retry:
            (agent_dir / "settings.json").write_text(json.dumps({
                "retry": {"enabled": True, "maxRetries": 1, "baseDelayMs": 1,
                          "provider": {"maxRetries": 0, "maxRetryDelayMs": 1000}},
            }) + "\n")
        if name in ("fresh-physical", "fresh-auto"):
            assert_fake_only_inventory(home, workspace, agent_dir, fake_port)

        before = fake_stats(fake_port)
        previous_attempts = before.get("attempts", {})
        attempts_before = previous_attempts if isinstance(previous_attempts, dict) else {}
        provider, model = ("bifrost", "auto") if launch_auto or native_retry or name in ("allowance-recovery", "auto-large-pool") else ("fake", "healthy")
        if name == "probe-consent-narrow":
            provider, model = "fake", "config-consent"
        config_renderer_cases = (
            "config-agent-renderer", "config-agent-renderer-narrow",
            "config-agent-renderer-expanded", "config-agent-renderer-failure",
        )
        if name in config_renderer_cases:
            provider, model = "fake", "config-renderer-failure" if name == "config-agent-renderer-failure" else "config-renderer"
        check_cancel(cancel)
        launch_pending = True
        launch_options: dict[str, Any] = {"extension": extension} if automatic_allowance else {}
        if name in ("notice-collapsed", "notice-expanded"):
            launch_options["extension"] = ROOT / "tests/fixtures/ui-expandable-notice.mjs"
        if name in ("classifier-select-provider", "classifier-clear-pin", "classifier-search", "classifier-search-empty") or name.startswith("classifier-test-context") or name.startswith("d04-context-"):
            launch_options["classifier_fixture"] = True
        capture = spawn_pi(log_path, workspace, agent_dir, provider, model, enable_tools=enable_tools, size=size,
                           fake_port=fake_port, **launch_options)
        launch_pending = False
        if not capture.owned:
            raise RuntimeError("capture session anchor did not own its process group")
        if capture.launch_error is not None:
            raise RuntimeError(capture.launch_error)
        master = capture.master
        assert master is not None  # spawn_pi always returns its PTY master
        os.set_blocking(master, False)
        reader_thread = threading.Thread(target=reader, args=(master, stop), daemon=True)
        reader_thread.start()

        wait_for_session_ready(log_path, size, cancel=cancel)
        if automatic_allowance:
            qualify_automatic_allowance(master, log_path, workspace, agent_dir, fake_port, size, cancel)
        if name.startswith("d04-context-"):
            qualify_context_ui(master, log_path, workspace, agent_dir, fake_port, size, name, cancel)
        if name.startswith("direct-context-"):
            qualify_direct_history_ui(master, log_path, fake_port, size, name, cancel)
        if reload_invalid_economics:
            fixture_config_path = workspace / "bifrost.json"
            fixture_config = json.loads(fixture_config_path.read_text())
            fixture_config["schemaVersion"] = 2
            fixture_config["economics"] = {
                "mode": "policy",
                "scopes": {"selected": {"kind": "model", "model": "fake/healthy"}},
                "sources": [{"id": "manual", "scopeRef": "selected", "authority": "declared"}],
                "admission": [],
            }
            fixture_config_path.write_text(json.dumps(fixture_config, indent=2) + "\n")
        if native_cancel:
            set_generation_gate(fake_port, "hold", "healthy")
        for delay, payload in actions:
            pause(cancel, delay)
            send(master, payload, cancel=cancel)
            pause(cancel, 1.5)

        if name in ("classifier-select-provider", "classifier-clear-pin"):
            wait_for_model_attempts(fake_port, attempts_before, ("healthy",), cancel=cancel)
            saved = json.loads((workspace / ".pi" / "bifrost.json").read_text())
            classifier = saved["classifier"]
            if classifier.get("backend") != "pi-native":
                raise AssertionError(f"classifier backend not saved: {classifier}")
            pin = classifier.get("piNative", {}).get("model")
            expected_pin = "fixture-class-b/fixture-model" if name == "classifier-select-provider" else None
            if pin != expected_pin:
                raise AssertionError(f"saved classifier model {pin!r}, expected {expected_pin!r}")
            expected_model = expected_pin or "fixture-class-a/fixture-model"
            calls = (workspace / "classifier-calls.txt").read_text().splitlines()
            if calls != [expected_model]:
                raise AssertionError(f"classifier calls {calls!r}, expected {[expected_model]!r}")

        if name == "classifier-select-provider" and "No matching models" not in log_path.read_text(errors="ignore"):
            raise AssertionError("classifier search did not show its empty state before recovery")

        if name in config_renderer_cases:
            renderer_model = "config-renderer-failure" if name == "config-agent-renderer-failure" else "config-renderer"
            wait_for_model_attempts(fake_port, attempts_before, (renderer_model,), cancel=cancel)
        if name == "classify":
            wait_for_model_attempts(
                fake_port,
                {key: int(value) for key, value in attempts_before.items() if isinstance(value, int)},
                ("classifier", "healthy"), cancel=cancel,
            )
        if name == "classifier-degradation":
            wait_for_model_attempts(
                fake_port,
                {key: int(value) for key, value in attempts_before.items() if isinstance(value, int)},
                ("classifier", "healthy"), cancel=cancel,
            )
        if name == "classifier-runtime-invalid":
            wait_for_model_attempts(fake_port, attempts_before, ("healthy",), cancel=cancel)
            attempts_after = fake_stats(fake_port).get("attempts", {})
            if not isinstance(attempts_after, dict):
                raise AssertionError("fake provider returned malformed attempt counts")
            if int(attempts_after.get("classifier", 0)) != int(attempts_before.get("classifier", 0)):
                raise AssertionError("invalid runtime state still dispatched a classifier request")
            state_path = workspace / ".pi" / "bifrost-state.json"
            if state_path.read_text() != runtime_state_override:
                raise AssertionError("classifier commands rewrote invalid runtime-state bytes")
        if name == "allowance-recovery":
            wait_for_model_attempts(
                fake_port,
                {key: int(value) for key, value in attempts_before.items() if isinstance(value, int)},
                ("usage-exhausted",), cancel=cancel,
            )
            wait_for_provider_request(fake_port, "fake-backup", "healthy", cancel=cancel)
        if native_retry:
            expected = ["fail"] if name == "native-failover-exhausted" else ["fail", "healthy"]
            wait_for_model_attempts(fake_port, attempts_before, expected, cancel=cancel)
            if native_cancel:
                # Cancel only after the alternate has reached the held provider.
                send(master, "\x1b", cancel=cancel)
                wait_for_closed_alternate(fake_port, len(before["stats"]), cancel=cancel)
                wait_stable(log_path, cancel=cancel)
            elif name == "native-failover-success":
                wait_stable(log_path, cancel=cancel)
        if name == "auto-large-pool":
            wait_for_model_attempts(fake_port, attempts_before, ("pool-000",), cancel=cancel)
            stats = fake_stats(fake_port)
            attempts = stats.get("attempts", {})
            if not isinstance(attempts, dict) or int(attempts.get("pool-000", 0)) <= int(attempts_before.get("pool-000", 0)):
                raise AssertionError("large-pool Auto routing did not generate with the first configured model")
            if any(int(attempts.get(f"pool-{index:03d}", 0)) > int(attempts_before.get(f"pool-{index:03d}", 0)) for index in range(1, 513)):
                raise AssertionError("large-pool Auto routing generated with a model other than the configured first model")
        if name == "reload-invalid-economics":
            wait_for_model_attempts(fake_port, attempts_before, ("healthy",), cancel=cancel)
        if name in ("fresh-physical", "fresh-auto"):
            wait_for_model_attempts(fake_port, attempts_before, ("healthy",), cancel=cancel)
            if (workspace / "bifrost.json").exists():
                raise AssertionError("fresh background setup wrote workspace config instead of project config")
            config_path = workspace / ".pi" / "bifrost.json"
            ownership_path = workspace / ".pi" / "bifrost-reconcile-ownership.json"
            if not config_path.is_file() or not ownership_path.is_file():
                raise AssertionError("fresh background setup did not persist project config and ownership receipt")
            saved = json.loads(config_path.read_text())
            supported_settings = {
                "schemaVersion", "enabled", "default", "models", "strategy", "categoryStrategies", "rules",
                "tierPolicies", "classifier", "cache", "debug", "reliability", "probe", "affinity",
            }
            if set(saved) - supported_settings:
                raise AssertionError("fresh background setup copied unsupported or unrelated config fields")
            if saved.get("default") not in saved.get("models", {}):
                raise AssertionError("fresh background config default does not name a saved tier")
            memberships = [model for values in saved.get("models", {}).values() for model in values]
            if "fake/healthy" not in memberships:
                raise AssertionError("fresh background config did not save the catalog model")
            source = json.loads((ROOT / "bifrost.json").read_text())
            for key in ("strategy", "cache", "debug", "reliability"):
                if key in source and saved.get(key) != source[key]:
                    raise AssertionError(f"fresh background config did not preserve supported {key} settings")
            expected_strategies = {
                tier: source.get("categoryStrategies", {}).get(tier, "first")
                for tier in saved.get("models", {})
            }
            if saved.get("categoryStrategies") != expected_strategies:
                raise AssertionError("fresh background config did not preserve generated-tier strategies")
            classifier = saved.get("classifier", {})
            if any(classifier.get(key) != value for key, value in source.get("classifier", {}).items()):
                raise AssertionError("fresh background config did not preserve public classifier settings")
            classifier_settings = {
                "enabled", "backend", "model", "method", "maxTokens", "temperature", "fallbackToRegex",
                "totalTimeoutMs", "minConfidence", "fallback", "apiKeyEnv", "typesafe", "piNative",
            }
            if set(classifier) - classifier_settings:
                raise AssertionError("fresh background config copied unsupported classifier fields")
            nested_classifier_settings = {
                "typesafe": {"model", "timeoutMs", "maxAttempts", "debug", "apiKeyEnv", "metrics"},
                "piNative": {"model", "timeoutMs", "maxAttempts"},
            }
            for key, supported in nested_classifier_settings.items():
                nested = classifier.get(key, {})
                if set(nested) - supported or set(nested.get("metrics", {})) - {"enabled"}:
                    raise AssertionError(f"fresh background config copied unsupported classifier {key} fields")
            if "systemPrompt" in classifier or "criteria" in classifier:
                raise AssertionError("fresh background config copied inherited classifier prompt content")
            receipt = json.loads(ownership_path.read_text())
            generated = [
                model
                for source in receipt.get("sources", {}).values()
                for models in source.get("generated", {}).values()
                for model in models
            ]
            if sorted(generated) != sorted(memberships):
                raise AssertionError("fresh background ownership receipt does not match saved generated memberships")
            first_run = " ".join((log_path.read_text(errors="ignore") if log_path.exists() else "").split()).lower()
            if "save bifrost setup?" in first_run or "choose classifier" in first_run or "select classifier" in first_run:
                raise AssertionError("fresh first prompt unexpectedly opened an init or classifier picker")
            if "in-memory pools" not in first_run:
                raise AssertionError("fresh setup did not expose the metadata-derived in-memory pools")
            if name == "fresh-auto" and "bifrost auto:" not in first_run:
                raise AssertionError("direct Auto first prompt did not visibly route through the discovered pool")
        if name == "init-refresh":
            config_path = workspace / ".pi" / "bifrost.json"
            if not config_path.exists():
                raise AssertionError("manual init did not save refreshed membership")
            saved = json.loads(config_path.read_text())
            memberships = [model for values in saved.get("models", {}).values() for model in values]
            if "manual/keep" not in memberships or "fake/healthy" not in memberships:
                raise AssertionError("manual init did not preserve manual membership and add catalog membership")
            if "fake/classifier" not in memberships or "fake/usage-exhausted" in memberships:
                raise AssertionError("manual init did not save only the successful probe memberships")
            ownership_path = workspace / ".pi" / "bifrost-reconcile-ownership.json"
            if not ownership_path.is_file():
                raise AssertionError("manual init did not save the generated-membership ownership receipt")
            receipt = json.loads(ownership_path.read_text())
            generated = [
                model
                for source in receipt.get("sources", {}).values()
                for models in source.get("generated", {}).values()
                for model in models
            ]
            if "fake/usage-exhausted" in generated or not {"fake/healthy", "fake/classifier"}.issubset(generated):
                raise AssertionError("manual init ownership receipt does not match successful probe results")
            if saved.get("customSetting") != {"preserve": True}:
                raise AssertionError("manual init changed an unrelated config field")
            if saved.get("classifier") != {
                "enabled": False,
                "backend": "prompt",
                "model": "fake/classifier",
                "criteria": {"general": "keep this criterion"},
            }:
                raise AssertionError("manual init changed explicit classifier settings")
            init_raw = log_path.read_text(errors="ignore") if log_path.exists() else ""
            init_screen = " ".join(re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", init_raw).split()).lower()
            if init_screen.count("apply this configuration?") != 1:
                raise AssertionError("manual init must ask exactly once to save the refreshed setup")
            if "choose classifier" in init_screen or "select classifier" in init_screen:
                raise AssertionError("manual init opened a classifier picker after save")
            if "save to project (.pi/bifrost.json)" not in init_screen or "model tiers" not in init_screen:
                raise AssertionError("manual init did not preview the project and model tiers")
            for tier, models in saved.get("models", {}).items():
                if not re.search(rf"(?<!\S){re.escape(tier.lower())} {len(models)}(?!\d)", init_screen):
                    raise AssertionError(f"manual init did not preview the saved total for tier {tier}")
            if sum(int(n) for n in re.findall(r"\+(\d+)", init_screen[init_screen.index("model tiers"):init_screen.index("classifier", init_screen.index("model tiers"))])) != 2:
                raise AssertionError("manual init did not preview two added model assignments")

        pause(cancel, 2.0)
        raw = log_path.read_text(errors="ignore") if log_path.exists() else ""
        screen = Screen(*size)
        screen.parse(raw)
        text = " ".join(re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", raw).split())
        if native_retry:
            generation_models = [f'{entry["provider"]}/{entry["model"]}' for entry in fake_stats(fake_port)["stats"][len(before["stats"]):]
                                 if entry["kind"] == "generation"]
            expected_routes = ["fake/fail"] if name == "native-failover-exhausted" else ["fake/fail", "fake-backup/healthy"]
            if generation_models != expected_routes:
                raise AssertionError(f"native retry generation sequence: {generation_models}, expected {expected_routes}")
            notice = ("Pi retry selected fake-backup/healthy after fake/fail failed"
                      if name != "native-failover-exhausted" else "No other eligible model for this turn. No alternate was sent for this retry. Review the failed turn. Run /bifrost inspect")
            if notice not in text:
                raise AssertionError(f"native retry notice missing: {notice}")

        if native_cancel:
            visible = " ".join(" ".join(screen.lines()).split())
            if not re.search(r"abort|cancel", visible, re.IGNORECASE):
                raise AssertionError(f"cancelled native recovery did not show a stop: {visible}")
            if any(notice in visible for notice in ("No further automatic retry was sent", "No terminal allowance retry was sent", "No terminal allowance retry was available")):
                raise AssertionError("cancelled alternate reported a contradictory stop or a reply")

        if name == "native-failover-success":
            visible = " ".join(" ".join(screen.lines()).split())
            for required in ("Pi retry selected fake-backup/healthy after fake/fail failed.", "(bifrost) auto", "→ healthy", "native recovery completed"):
                if required not in visible:
                    raise AssertionError(f"narrow native recovery lost {required!r}: {visible}")

        if name in ("dimout-observe", "dimout-observe-narrow", "dimout-any-window", "dimout-any-window-narrow"):
            visible = " ".join(" ".join(screen.lines()).split())
            allowance_label = "18% left · weekly" if name.startswith("dimout-any-window") else "20% left · day"
            protection_label = "preview alternative models."
            for required in ("Bifrost · Allowance pressure", allowance_label, "Alternatives (1): fake/classifier", "Dimout did not change selection.", protection_label):
                if required not in visible:
                    raise AssertionError(f"Dimout observe widget lost {required!r}: {visible}")
            generated = [entry["model"] for entry in fake_stats(fake_port)["stats"][len(before["stats"]):]
                         if entry["kind"] == "generation"]
            if generated != ["healthy"]:
                raise AssertionError(f"Dimout observe changed dispatch: {generated}")

        if name == "probe-consent-narrow":
            # Real Pi rendered the shipped bifrost_config probe consent dialog in a
            # 60x24 terminal with 20 registered models. The frame must keep the title,
            # the full model list, the token budget, the caveats, the choice and the
            # key hints: Pi keeps the bottom of an overflowing dialog, so an over-tall
            # body silently scrolls real content off the top.
            captured = " ".join(screen.lines())
            for required in (
                "Run the live probe?",
                "20 probes, one each, no fallback",
                "fake/config-consent",
                "fake/step-3-flash",
                "5 output tokens each",
                "raise/omit",
                "retries may add",
                "charges may apply",
                "→ Yes",
                "navigate",
            ):
                if required not in captured:
                    raise AssertionError(
                        f"narrow probe consent dialog lost {required!r}; captured screen:\n" + "\n".join(screen.lines()),
                    )

        assert_no_network_violations(home)
        txt_path.write_text("\n".join(screen.lines()) + "\n")
        screen.draw(png_path)
        if name == "classifier-test-context-narrow":
            qualify_classifier_test_recovery(master, log_path, fake_port, size, name, cancel)
        if name == "dimout-observe":
            # No input after the visible capture: the native timer must clear
            # the widget while the editor remains idle.
            pause(cancel, 31)
            idle = Screen(*size)
            idle.parse(log_path.read_text(errors="ignore"))
            if "Bifrost · Allowance pressure" in " ".join(idle.lines()):
                raise AssertionError("Dimout widget survived its idle deadline")
            idle.draw(OUT / "dimout-observe-expired.png")
            assert_no_network_violations(home)
        if name == "dimout-observe-narrow":
            # Reload while the first widget is live. The new configuration
            # generation owns neither its presentation nor its episode latch.
            send(master, "/bifrost reload\r", cancel=cancel)
            pause(cancel, 1.5)
            wait_stable(log_path, cancel=cancel)
            reloaded = Screen(*size)
            reloaded.parse(log_path.read_text(errors="ignore"))
            if "Bifrost · Allowance pressure" in " ".join(reloaded.lines()):
                raise AssertionError("config replacement retained the old Dimout widget")
            reloaded.draw(OUT / "dimout-observe-reloaded.png")
            next_before = fake_stats(fake_port)
            send(master, "dimout pressure witness\r", cancel=cancel)
            wait_for_model_attempts(fake_port, next_before["attempts"], ("healthy",), cancel=cancel)
            wait_stable(log_path, cancel=cancel)
            next_screen = Screen(*size)
            next_screen.parse(log_path.read_text(errors="ignore"))
            if "Bifrost · Allowance pressure" not in " ".join(next_screen.lines()):
                raise AssertionError("new config generation did not present a fresh Dimout observation")
            next_routes = [entry["model"] for entry in fake_stats(fake_port)["stats"][len(next_before["stats"]):]
                           if entry["kind"] == "generation"]
            if next_routes != ["healthy"]:
                raise AssertionError(f"Dimout reload changed dispatch: {next_routes}")
            assert_no_network_violations(home)
        if name == "dimout-any-window-narrow":
            # Missing facts disable protection, not routing. Reloaded fresh facts
            # must restore presentation without restarting Pi or changing dispatch.
            config_path = workspace / "bifrost.json"
            original = config_path.read_text()
            missing = json.loads(original)
            missing["economics"]["observations"] = []
            missing["economics"]["sources"] = []
            config_path.write_text(json.dumps(missing) + "\n")
            send(master, "/bifrost reload\r", cancel=cancel)
            pause(cancel, 1.5)
            inactive_before = fake_stats(fake_port)
            send(master, "dimout pressure witness\r", cancel=cancel)
            wait_for_model_attempts(fake_port, inactive_before["attempts"], ("healthy",), cancel=cancel)
            wait_stable(log_path, cancel=cancel)
            inactive = Screen(*size)
            inactive.parse(log_path.read_text(errors="ignore"))
            text = " ".join(" ".join(inactive.lines()).split())
            for required in ("Dimout protection inactive for general", "Automatic acquisition is unsupported", "Normal routing continues."):
                if required not in text:
                    raise AssertionError(f"inactive Dimout lost {required!r}: {text}")
            if "Bifrost · Allowance pressure" in text:
                raise AssertionError("missing facts retained pressure widget")
            inactive.draw(OUT / "dimout-any-window-inactive.png")
            fresh = json.loads(original)
            fresh["economics"]["observations"][0].update({
                "revision": 2, "observedAt": int(time.time() * 1000) - 1,
                "expiresAt": int(time.time() * 1000) + 600000,
            })
            config_path.write_text(json.dumps(fresh) + "\n")
            send(master, "/bifrost reload\r", cancel=cancel)
            pause(cancel, 1.5)
            recovered_before = fake_stats(fake_port)
            send(master, "dimout pressure witness\r", cancel=cancel)
            wait_for_model_attempts(fake_port, recovered_before["attempts"], ("healthy",), cancel=cancel)
            wait_stable(log_path, cancel=cancel)
            recovered = Screen(*size)
            recovered.parse(log_path.read_text(errors="ignore"))
            text = " ".join(" ".join(recovered.lines()).split())
            for required in ("Bifrost · Allowance pressure", "18% left · weekly", "Dimout did not change selection."):
                if required not in text:
                    raise AssertionError(f"recovered Dimout lost {required!r}: {text}")
            generated = [entry["model"] for entry in fake_stats(fake_port)["stats"][len(inactive_before["stats"]):]
                         if entry["kind"] == "generation"]
            if generated != ["healthy", "healthy"]:
                raise AssertionError(f"Dimout inactive/recovery changed dispatch: {generated}")
            recovered.draw(OUT / "dimout-any-window-recovered.png")
            assert_no_network_violations(home)
        if native_cancel:
            # Keep the cancellation screenshot, then prove the editor accepts a
            # fresh turn and the cancelled alternate did not become an anchor.
            set_generation_gate(fake_port, "release", "healthy")
            next_before = fake_stats(fake_port)
            send(master, "native retry after cancellation\r", cancel=cancel)
            wait_for_model_attempts(fake_port, next_before["attempts"], ("fail", "healthy"), cancel=cancel)
            wait_stable(log_path, cancel=cancel)
            next_routes = [f'{entry["provider"]}/{entry["model"]}'
                           for entry in fake_stats(fake_port)["stats"][len(next_before["stats"]):]
                           if entry["kind"] == "generation"]
            if next_routes != ["fake/fail", "fake-backup/healthy"]:
                raise AssertionError(f"cancelled alternate changed next-turn affinity: {next_routes}")
            assert_no_network_violations(home)
        check_cancel(cancel)
        validate_capture_output(name)
        if name == "preview":
            final_stats = fake_stats(fake_port)
            if len(final_stats["stats"]) != len(before["stats"]):
                raise AssertionError("physical retention rejection must not produce a provider attempt")
        return png_path
    finally:
        capture_error = sys.exc_info()[1]
        step_errors: list[BaseException] = []
        retired = False
        try:
            retired = retire_reader(reader_thread, stop)
            if not retired:
                raise RuntimeError("PTY reader did not retire; master retained")
        except BaseException as error:
            step_errors.append(error)
        try:
            if launch_pending and capture is None:
                raise RuntimeError("ui-smoke launch ownership not returned")
            cleanup_capture(workspace, capture, remove_fixture=False, close_master=retired)
        except BaseException as error:
            step_errors.append(error)
        finally:
            if not retired and capture is not None and capture.master is not None:
                try:
                    if retire_reader(reader_thread, stop):
                        os.close(capture.master)
                except BaseException as error:
                    step_errors.append(error)
        try:
            if fake_process is not None and native_cancel:
                if fake_port is None:
                    raise RuntimeError("fake provider port unavailable during cancellation cleanup")
                set_generation_gate(fake_port, "release", "healthy")
        except BaseException as error:
            step_errors.append(error)
        try:
            if fake_process is not None:
                stop_process(fake_process)
            elif provider_pending:
                raise RuntimeError("provider startup failed; diagnostics retained")
        except BaseException as error:
            step_errors.append(error)
        try:
            assert_no_network_violations(home)
        except BaseException as error:
            step_errors.append(error)
        if not step_errors:
            try:
                shutil.rmtree(workspace)
            except OSError as error:
                step_errors.append(error)
        if step_errors:
            for error in step_errors:
                print(f"ui-smoke cleanup step failed: {error}; fixture preserved at {workspace}", file=sys.stderr)
            if capture_error is None:
                raise step_errors[0]
        if capture_error is None:
            check_cancel(cancel)


def capture_outputs(name: str) -> list[Path]:
    paths = [OUT / f"{name}{suffix}" for suffix in (".ansi.log", ".txt", ".png")]
    if name.startswith("direct-context-"):
        for stage in ("eligible", "inspect", "context-expanded", "decision-scrolled"):
            paths.extend(OUT / f"{name}-{stage}{suffix}" for suffix in (".png", ".txt"))
    if name.startswith("d04-context-"):
        for stage in ("pinned", "unknown", "eligible", "inspect", "context-expanded", "decision-scrolled", "aborted", "aborted-inspect", "recovered", "unsupported", "unsupported-inspect",
                      "floating", "missing", "cloudflare", "cloudflare-inspect", "cloudflare-context-expanded",
                      "cloudflare-decision-scrolled", "decisions-failure", "decisions-failure-inspect", "decisions-recovery"):
            paths.extend(OUT / f"{name}-{stage}{suffix}" for suffix in (".png", ".txt"))
    if name == "classifier-test-context-narrow":
        stages = ["initial-closed", "recovered", "cancelled", "after-cancel"]
        stages.extend(f"{mode}{suffix}" for mode in ("low-confidence", "timeout", "auth") for suffix in ("", "-scrolled", "-closed"))
        # All terminal frames remain in the labelled interaction bundle.
        # Keep three representative screenshots within the existing file budget.
        paths.extend(OUT / f"{name}-{stage}.txt" for stage in stages)
        paths.extend(OUT / f"{name}-{stage}.png" for stage in ("low-confidence", "low-confidence-scrolled", "after-cancel"))
    if name == "dimout-observe":
        paths.append(OUT / "dimout-observe-expired.png")
    if name == "dimout-observe-narrow":
        paths.append(OUT / "dimout-observe-reloaded.png")
    if name == "dimout-any-window-narrow":
        paths.extend([OUT / "dimout-any-window-inactive.png", OUT / "dimout-any-window-recovered.png"])
    if name in ("dimout-automatic-recovery", "dimout-automatic-recovery-wide"):
        prefix = "dimout-automatic-wide" if name.endswith("-wide") else "dimout-automatic"
        for stage in ("acquired", "steady", "inspect", "inspect-scrolled", "healthy", "healthy-inspect", "unsupported-binding"):
            paths.extend(OUT / f"{prefix}-{stage}{suffix}" for suffix in (".png", ".txt"))
        paths.extend(OUT / f"{prefix}-{suffix}" for suffix in ("inspect.json", "inspect-plain.txt", "usage.jsonl", "healthy.json", "unsupported-binding.json", "notices.jsonl", "recovery-witness.json"))
    return paths


def validate_capture_output(name: str) -> None:
    for path in capture_outputs(name):
        if not path.is_file() or path.stat().st_size == 0:
            raise AssertionError(f"missing or empty capture output: {path}")


def validate_config_renderer_capture(name: str) -> None:
    text = (OUT / f"{name}.txt").read_text(errors="ignore")
    if name == "config-agent-renderer-failure":
        if "status: usage" not in text or "Nothing was written" not in text or "Apply did not complete" in text:
            raise AssertionError("config-agent TUI did not preserve the complete isError tool report")
    elif name.endswith("expanded"):
        if "known but unavailable models" not in text or "available model inventory" not in text:
            raise AssertionError("expanded config-agent TUI did not show detailed report content")
    elif "Configuration inspected" not in text or "Default tier" not in text:
        raise AssertionError("config-agent TUI did not render concise inspection summary")


def validate_capture_assertions(name: str) -> None:
    if name == "startup":
        startup_text = (OUT / "startup.txt").read_text(errors="ignore")
        # Footer stays Pi-owned: Pi renders the physical model label and
        # Bifrost contributes only a separate status line.
        if "(fake) healthy" not in startup_text:
            raise AssertionError("startup footer lost Pi's physical model label (footer must stay Pi-owned)")
        if "Bifrost ·" not in startup_text:
            raise AssertionError("startup did not render the Bifrost status line")
    if name == "dashboard":
        dashboard_text = (OUT / "dashboard.txt").read_text(errors="ignore")
        # Native picker renders ten rows; deeper actions are exercised below.
        if "→ /bifrost off" not in dashboard_text or "/bifrost classifier status" not in dashboard_text:
            raise AssertionError("dashboard picker did not render the root command list")
        if "(1/28)" not in dashboard_text:
            raise AssertionError("dashboard picker lost its bounded page indicator")
        if "(fake) healthy" not in dashboard_text or "Bifrost ·" not in dashboard_text:
            raise AssertionError("dashboard footer is not Pi-owned with a separate Bifrost status")
    if name == "dashboard-scrolled":
        text = (OUT / f"{name}.txt").read_text(errors="ignore")
        if "→ /bifrost validate" not in text or "(12/28)" not in text:
            raise AssertionError("native picker did not reach the offscreen validate command")
    if name == "dashboard-selected":
        text = (OUT / f"{name}.txt").read_text(errors="ignore")
        if "Bifrost validate" not in text or "validation (loaded effective config)" not in text:
            raise AssertionError("native picker did not select and execute the offscreen command")
    if name == "dashboard-cancelled":
        text = (OUT / f"{name}.txt").read_text(errors="ignore")
        if "picker-returned-control" not in text or "↑↓ navigate" in text or "Bifrost validate" in text:
            raise AssertionError("native picker cancellation did not return control without executing")
    if name in ("notice-collapsed", "notice-expanded"):
        text = (OUT / f"{name}.txt").read_text(errors="ignore")
        expanded = name == "notice-expanded"
        for required in ("Notice expansion fixture", "Main message stays visible."):
            if required not in text:
                raise AssertionError(f"native notice lost {required!r}")
        if ("Expanded fixture detail" in text) != expanded or ("Collapsed fixture summary" in text) == expanded:
            raise AssertionError("native notice did not switch collapsed and expanded details")
        if ("(ctrl+o to expand)" in text) == expanded:
            raise AssertionError("native notice expansion hint does not match its state")
    if name == "classifier-runtime-invalid":
        runtime_log = (OUT / "classifier-runtime-invalid.ansi.log").read_text(errors="ignore")
        runtime_text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\\\)", "", runtime_log).lower()
        if "off · blocked (runtime-state-invalid)" not in runtime_text or "classification is paused" not in runtime_text:
            raise AssertionError("classifier status did not consistently report the fail-closed runtime state")
        if "runtime state is invalid" not in runtime_text:
            raise AssertionError("classifier on did not refuse while runtime state was invalid")
    if name.startswith("classifier-status"):
        status_text = (OUT / f"{name}.txt").read_text(errors="ignore")
        for required in (
            "Bifrost · classifier status",
            "Status",
            "Configured",
            "Backend",
            "typesafe",
            "Endpoint",
            "https://api.typesafe.ai/v1/systemone",
            "Credential",
            "missing",
            "Fallback",
            "fake/classifier",
        ):
            if required not in status_text:
                raise AssertionError(f"classifier status lost {required!r}; captured screen:\n{status_text}")
        if "On · ready (configuration)" not in status_text:
            raise AssertionError(f"classifier status did not lead with the effective state; captured screen:\n{status_text}")
        # Screen lines are already replayed at the screen width, so a
        # width check here cannot fail. The required values above are
        # the real signal: the 42-column endpoint only stays contiguous
        # when no renderer line wrapped it. Renderer width is asserted
        # in tests/classifier-status.test.ts, before terminal replay.
    if name.startswith("classifier-test"):
        test_text = (OUT / f"{name}.txt").read_text(errors="ignore")
        required = ["backend:", "cache: bypassed (diagnostic)"]
        if name.startswith("classifier-test-context") and name != "classifier-test-context-denied":
            required += ["mode: synthetic context", "history: included", "Accepted:"]
        elif name == "classifier-test-context-denied":
            required += ["mode: synthetic context", "Not sent: context denied"]
        else:
            required += ["mode: synthetic prompt only", "Accepted:"]
        for item in required:
            if item not in test_text:
                raise AssertionError(f"classifier test lost {item!r}; captured screen:\n{test_text}")
    if name in ("classifier-search", "classifier-search-empty"):
        picker_text = " ".join((OUT / f"{name}.txt").read_text(errors="ignore").split())
        expected = "fixture-model [fixture-class-b]" if name == "classifier-search" else "No matching models"
        if expected not in picker_text or (name == "classifier-search" and "fixture-model [fixture-class-a]" in picker_text):
            raise AssertionError(f"classifier search showed the wrong results: {picker_text}")
    if name == "classifier-auto-pick-empty":
        picker_text = " ".join((OUT / "classifier-auto-pick-empty.txt").read_text(errors="ignore").split())
        if any(required not in picker_text for required in (
            "Select classifier model", "Auto-pick", "Uses first model in Pi's catalog",
        )):
            raise AssertionError(f"native classifier picker did not show the Auto-pick provider warning: {picker_text}")
    if name == "classifier-picker":
        picker_text = (OUT / "classifier-picker.txt").read_text(errors="ignore")
        if "Classifier backend" not in picker_text or "prompt — choose a Pi model" not in picker_text:
            raise AssertionError("classifier picker did not render the backend choices")
        if "(fake) healthy" not in picker_text or "Bifrost ·" not in picker_text:
            raise AssertionError("classifier picker footer is not Pi-owned with a separate Bifrost status")
    if name == "preview-trace":
        trace_text = " ".join((OUT / "preview-trace.txt").read_text(errors="ignore").split())
        if "route trace v1" not in trace_text or "affinity: sticky" not in trace_text:
            raise AssertionError(f"Auto default preview trace did not render sticky affinity: {trace_text}")
    if name == "preview":
        preview_text = " ".join((OUT / "preview.txt").read_text(errors="ignore").split())
        if "sticky is supported for Auto user turns only" not in preview_text:
            raise AssertionError(f"physical affinity rejection did not name the authored mode: {preview_text}")
    if name in ("config-agent-renderer", "config-agent-renderer-narrow", "config-agent-renderer-expanded", "config-agent-renderer-failure"):
        validate_config_renderer_capture(name)
    if name == "validate":
        validate_text = (OUT / "validate.txt").read_text(errors="ignore")
        if "validation (loaded effective config)" not in validate_text:
            raise AssertionError("validate UI did not render the loaded-config label")
    if name == "inspect":
        text = (OUT / "inspect.txt").read_text(errors="ignore")
        if "Loaded configuration · local snapshot" not in text or "Tier: general" in text or "Full configuration" not in text or "Diagnostics" not in text:
            raise AssertionError("inspect did not show the interactive local snapshot")
    if name == "inspect-expanded":
        text = (OUT / "inspect-expanded.txt").read_text(errors="ignore")
        for required in ("Classification", "Setting source:", "Readiness:", "Evidence:", "Read at:"):
            if required not in text:
                raise AssertionError(f"expanded inspect missing {required}")
    if name == "inspect-config":
        text = (OUT / "inspect-config.txt").read_text(errors="ignore")
        if "Full configuration" not in text or '"strategy": "first"' not in text or '"backend": "prompt"' not in text or '"enabled": false' not in text:
            raise AssertionError("inspect did not expand effective configuration")
    if name == "inspect-escape":
        text = (OUT / "inspect-escape.txt").read_text(errors="ignore")
        if "escape-check" not in text or "Bifrost inspect" in text:
            raise AssertionError("escape did not close inspect")
    if name == "inspect-report":
        text = (OUT / "inspect-report.txt").read_text(errors="ignore")
        for required in ("Diagnostics · local snapshot", "Model catalog", "Models by tier", "Reliability ·"):
            if required not in text:
                raise AssertionError(f"inspect report missing {required}")
    if name == "inspect-narrow":
        text = (OUT / "inspect-narrow.txt").read_text(errors="ignore")
        if "Bifrost inspect" not in text or "Setting source: configuration" not in text or "Enter expand" not in text:
            raise AssertionError("narrow inspect did not expose expanded classification and controls")
    if name == "inspect-short":
        text = (OUT / "inspect-short.txt").read_text(errors="ignore")
        if "▸ Classification" not in text or "Enter expand" not in text or "Esc close" not in text:
            raise AssertionError("short inspect did not show the compact classification and controls")
    if name == "inspect-short-expanded":
        text = (OUT / "inspect-short-expanded.txt").read_text(errors="ignore")
        if "Setting source: configuration" not in text or "Enter expand" not in text:
            raise AssertionError("short inspect did not navigate to expanded classification")
    if name == "inspect-narrow-scrolled":
        text = (OUT / "inspect-narrow-scrolled.txt").read_text(errors="ignore")
        if "Bifrost inspect" not in text or "Cooldown scope:" not in text:
            raise AssertionError("narrow inspect did not reveal report content after scrolling")
    if name == "inspect-reserve":
        reserve_text = (OUT / "inspect-reserve.txt").read_text(errors="ignore")
        if "Economics policy · observe" not in reserve_text or "Source: manual-estimate · scope: example-provider · authority: estimated" not in reserve_text:
            raise AssertionError("inspect UI did not render sanitized reserve policy evidence")
        if "Dimout: enabled (2 configured tiers)" not in reserve_text:
            raise AssertionError("inspect UI did not render the Dimout configuration and plural tier count")
        footers = [line for line in reserve_text.splitlines() if "● Bifrost" in line]
        if not footers or any("Dimout" in line for line in footers):
            raise AssertionError("persistent footer must not show Dimout state")
        if not any("reserve observe" in line for line in footers):
            raise AssertionError("persistent footer lost the reserve state")
    if name == "classifier-degradation":
        degradation_text = (OUT / "classifier-degradation.txt").read_text(errors="ignore").lower()
        if "pi-native classifier" not in degradation_text or "prompt classifier" not in degradation_text:
            raise AssertionError("classifier degradation UI did not show the primary failure and actual prompt fallback")
    if name == "allowance-recovery":
        recovery_text = (OUT / "allowance-recovery.txt").read_text(errors="ignore").lower()
        if "retrying once with fake-backup/healthy" not in recovery_text:
            raise AssertionError("allowance recovery UI did not show the alternate model action")
        if "fake-backup/healthy" not in recovery_text or "healthy" not in recovery_text:
            raise AssertionError("allowance recovery UI did not show the resulting model response or active model")
        if "(bifrost) auto" not in recovery_text or "→ healthy" not in recovery_text:
            raise AssertionError("allowance recovery UI did not restore the Auto footer to the successful alternate model")
    if name == "strict-no-route":
        strict_text = (OUT / "strict-no-route.txt").read_text(errors="ignore")
        if "restricted keep this text" not in strict_text or "turn was not sent" not in strict_text:
            raise AssertionError("strict no-route did not show the rejection and restore the typed prompt")
    if name == "strict-no-route-pending-inspect":
        pending_text = (OUT / "strict-no-route-pending-inspect.txt").read_text(errors="ignore")
        pending_log = (OUT / "strict-no-route-pending-inspect.ansi.log").read_text(errors="ignore")
        if "turn was not sent" not in pending_log:
            raise AssertionError("pending-state scenario did not reject the no-route turn")
        if "Warning: Model catalog refresh needed." not in pending_text:
            raise AssertionError("inspect did not show the refresh-needed state after a no-route turn")
    if name == "auto-large-pool":
        large_pool_text = (OUT / "auto-large-pool.txt").read_text(errors="ignore").lower()
        if "(bifrost) auto" not in large_pool_text:
            raise AssertionError("large-pool Auto routing did not restore the Auto status in the footer")
    if name == "reload-invalid-economics":
        reload_text = " ".join((OUT / "reload-invalid-economics.txt").read_text(errors="ignore").split())
        prefix = "Bifrost config reload rejected:"
        body = "workspace config economics contains an invalid source-local policy."
        if reload_text.count(prefix) != 1 or reload_text.count(body) != 1:
            raise AssertionError("invalid economics reload should report the rejection once in the current UI")
        if "hello after rejected reload" not in reload_text or "healthy" not in reload_text:
            raise AssertionError("last-good routing config did not remain active after the rejected reload")


def run_capture(capture_spec, cancel: threading.Event) -> Path:
    check_cancel(cancel)
    name, enabled, actions = capture_spec[:3]
    config_override = capture_spec[3] if len(capture_spec) > 3 else None
    if name in ("dimout-observe", "dimout-observe-narrow", "dimout-any-window", "dimout-any-window-narrow"):
        config_override = json.loads(json.dumps(config_override))
        observation = config_override["economics"]["observations"][0]
        now = int(time.time() * 1000)
        observation.update(observedAt=now - 1000, expiresAt=now + 600000)
    if name in ("dimout-automatic-recovery", "dimout-automatic-recovery-wide"):
        config_override = json.loads(json.dumps(config_override))
        now = int(time.time() * 1000)
        config_override["economics"]["observations"][0].update(observedAt=now - 1000, expiresAt=now + 600000)
    model_inventory = capture_spec[4] if len(capture_spec) > 4 else []
    reload_invalid_economics = capture_spec[5] if len(capture_spec) > 5 else False
    fresh_install = capture_spec[6] if len(capture_spec) > 6 else False
    launch_auto = capture_spec[7] if len(capture_spec) > 7 else False
    only_models = capture_spec[8] if len(capture_spec) > 8 else None
    runtime_state_override = capture_spec[9] if len(capture_spec) > 9 else None
    enable_tools = capture_spec[10] if len(capture_spec) > 10 else False
    size = capture_spec[11] if len(capture_spec) > 11 else (WIDTH, HEIGHT)
    print(f"[ui-smoke] capturing {name}…", flush=True)
    started = time.monotonic()
    result = capture(
        name,
        enabled,
        actions,
        config_override,
        model_inventory,
        reload_invalid_economics,
        fresh_install,
        launch_auto,
        only_models,
        runtime_state_override,
        enable_tools,
        size,
        cancel=cancel,
    )
    check_cancel(cancel)
    validate_capture_assertions(name)
    print(f"[ui-smoke] captured {name} in {time.monotonic() - started:.3f}s", flush=True)
    return result


SHARDS_ENV = "BIFROST_UI_SHARDS"
SHARD_INDEX_ENV = "BIFROST_UI_SHARD_INDEX"
MAX_SHARDS = 6
# Allow the existing capture cleanup (reader, process group and provider) to finish.
SHARD_STOP_TIMEOUT = 30.0


def shard_count() -> int:
    raw = os.environ.get(SHARDS_ENV, "1").strip()
    try:
        count = int(raw)
    except ValueError as error:
        raise SystemExit(f"{SHARDS_ENV} must be an integer, got {raw!r}") from error
    if not 1 <= count <= MAX_SHARDS:
        raise SystemExit(f"{SHARDS_ENV} must be between 1 and {MAX_SHARDS}, got {count}")
    return count


def shard_index(count: int) -> int:
    """The slice this process owns, or -1 for the parent that spawns them."""
    raw = os.environ.get(SHARD_INDEX_ENV, "").strip()
    if raw == "":
        return -1
    try:
        index = int(raw)
    except ValueError as error:
        raise SystemExit(f"{SHARD_INDEX_ENV} must be an integer, got {raw!r}") from error
    if not 0 <= index < count:
        raise SystemExit(f"{SHARD_INDEX_ENV} must be between 0 and {count - 1}, got {index}")
    return index


def stop_shards(shards: list[subprocess.Popen]) -> None:
    """Request cooperative cleanup together, then reap within one shared bound."""
    for process in shards:
        if process.poll() is None:
            process.terminate()
    deadline = time.monotonic() + SHARD_STOP_TIMEOUT
    for process in shards:
        try:
            process.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            pass
    survivors = [process for process in shards if process.poll() is None]
    for process in survivors:
        print(f"[ui-smoke] shard {process.pid} exceeded cleanup grace", file=sys.stderr)
        process.kill()
    deadline = time.monotonic() + KILL_TIMEOUT
    unreaped = []
    for process in survivors:
        try:
            process.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            unreaped.append(process.pid)
    if unreaped:
        raise RuntimeError(f"ui-smoke shards did not terminate: {unreaped}")


def run_shards(count: int, cancel: threading.Event) -> int:
    """Join isolated capture shards; cancellation or any failed shard fails closed."""
    script = str(Path(__file__).resolve())
    shards: list[subprocess.Popen] = []
    try:
        for index in range(count):
            if cancel.is_set():
                return 1
            print(f"[ui-smoke] starting shard {index + 1}/{count}", flush=True)
            environment = dict(os.environ, **{SHARDS_ENV: str(count), SHARD_INDEX_ENV: str(index)})
            shards.append(subprocess.Popen([sys.executable, script, *sys.argv[1:]], env=environment))
        pending = list(shards)
        while pending:
            if cancel.is_set():
                return 1
            for process in list(pending):
                code = process.poll()
                if code is None:
                    continue
                pending.remove(process)
                if code != 0:
                    return code if code > 0 else 1
            if pending:
                time.sleep(0.25)
        return 1 if cancel.is_set() else 0
    finally:
        stop_shards(shards)


def run_captures(captures, cancel: threading.Event, *, workers: int) -> list[Path]:
    names = [spec[0] for spec in captures]
    outputs = [path for name in names for path in capture_outputs(name)]
    if len(outputs) != len(set(outputs)):
        raise AssertionError("duplicate capture output names")
    if workers not in (1, 2, 3):
        raise ValueError("expected one to three capture workers")

    primary_failure = []
    failure_lock = threading.Lock()

    def run(spec):
        try:
            check_cancel(cancel)
            return run_capture(spec, cancel)
        except BaseException as error:
            if not isinstance(error, CaptureCancelled):
                with failure_lock:
                    if not primary_failure:
                        primary_failure.append(error)
            cancel.set()
            print(f"ui-smoke capture {spec[0]} failed: {error}", file=sys.stderr, flush=True)
            raise

    results = []
    if workers == 1:
        for spec in captures:
            results.append(run(spec))
    else:
        with ThreadPoolExecutor(max_workers=workers) as executor:
            for offset in range(0, len(captures), workers):
                check_cancel(cancel)
                # Submit only this batch; wait for every admitted capture to
                # settle before starting another. Workers check stop on entry.
                batch = [executor.submit(run, spec) for spec in captures[offset:offset + workers]]
                wait(batch)
                if primary_failure:
                    raise primary_failure[0]
                results.extend(future.result() for future in batch)
    check_cancel(cancel)
    if results != [OUT / f"{name}.png" for name in names]:
        raise AssertionError("capture result inventory mismatch")
    return results


def consolidate_interaction_evidence() -> None:
    # Preserve all successful witness text and terminal streams in one bounded
    # inventory entry; keep each screenshot separately for review.
    names = ("dashboard", "dashboard-scrolled", "dashboard-selected", "dashboard-cancelled", "notice-collapsed", "notice-expanded")
    if not (OUT / "dashboard.ansi.log").is_file():
        return  # Focused integration callers may capture unrelated scenarios only.
    target = OUT / "interaction-evidence.ansi.log"
    # Retain every terminal stream and context stage text in the existing
    # labelled bundle. Keep every PNG individually addressable.
    paths = sorted(path for path in OUT.glob("*.ansi.log") if path != target)
    paths.extend(OUT / f"{name}.txt" for name in names[1:])
    paths.extend(sorted(OUT.glob("d04-context-*.txt")))
    paths.extend(sorted(OUT.glob("direct-context-*.txt")))
    paths.extend(sorted(OUT.glob("classifier-test*.txt")))
    paths.extend(sorted(OUT.glob("inspect*.txt")))
    with target.open("wb") as output:
        for path in paths:
            output.write(f"\n--- {path.name} ---\n".encode())
            output.write(path.read_bytes())
    for path in paths:
        path.unlink()


def pinned_pi_version() -> str:
    """package.json owns the single qualified host version; never repeat it."""
    return json.loads((ROOT / "package.json").read_text())["devDependencies"][
        "@earendil-works/pi-coding-agent"
    ]


def main() -> int:
    cancel = CaptureStop()
    previous = {sig: signal.signal(sig, cancel.request_stop) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        version = subprocess.run([PI, "--version"], capture_output=True, text=True, timeout=5, check=True).stdout.strip()
        print(f"[ui-smoke] using pinned Pi {version}")
        pinned = pinned_pi_version()
        if version != pinned:
            raise AssertionError(f"expected pinned Pi {pinned}, got {version}")
        d04_context_config = {"classifier": {"enabled": True, "backend": "pi-native",
            "piNative": {"model": "typesafe/fixture-jev", "timeoutMs": 10000},
            "context": {"enabled": True}, "fallback": "regex", "criteria": {"general": "General work"}},
            "cache": {"enabled": False}, "reliability": {"enabled": False}}
        direct_context_config = {"classifier": {"enabled": True, "backend": "typesafe",
            "context": {"enabled": True, "maxExchanges": 2}, "fallback": "regex", "criteria": {"general": "General work"}},
            "cache": {"enabled": False}, "reliability": {"enabled": False}}
        context_test_narrow_config = json.loads(json.dumps(d04_context_config))
        context_test_narrow_config["classifier"]["piNative"].update(timeoutMs=3000, maxAttempts=1)
        dimout_observe_config = {
            "schemaVersion": 2, "strategy": "first",
            "models": {"general": ["fake/healthy", "fake/classifier"]},
            "rules": [{"pattern": "dimout pressure witness", "model": "general"}],
            "economics": {
                "mode": "policy", "admission": [],
                "scopes": {"quota": {"kind": "model", "model": "fake/healthy"}},
                "sources": [{"id": "manual", "scopeRef": "quota", "authority": "declared"}],
                "observations": [{
                    "sourceId": "manual", "scopeRef": "quota", "billing": "subscription",
                    "observedAt": int(time.time() * 1000) - 1000, "expiresAt": int(time.time() * 1000) + 600000, "revision": 1,
                    "windows": [{"id": "day", "period": {"id": "p1", "sequence": 1}, "unit": "ratio", "remaining": 0.2}],
                }],
                "dimout": {"mode": "observe", "tiers": {"general": {"scopeRef": "quota", "windowId": "day", "alternatives": ["fake/classifier"]}}},
            },
        }
        dimout_any_config = json.loads(json.dumps(dimout_observe_config))
        del dimout_any_config["economics"]["dimout"]["tiers"]["general"]["windowId"]
        dimout_any_config["economics"]["observations"][0]["windows"] = [
            {"id": "day", "period": {"id": "p1", "sequence": 1}, "unit": "ratio", "remaining": 0.8},
            {"id": "weekly", "period": {"id": "p1", "sequence": 1}, "unit": "ratio", "remaining": 0.18},
        ]
        automatic_config = {
            "schemaVersion": 2, "strategy": "first", "default": "general",
            "categoryStrategies": {"general": "first", "quick": "first"},
            "models": {"general": ["openai-codex/gpt-5.1-codex-mini", "fake/healthy"], "quick": ["fake/healthy", "fake/classifier"]},
            "rules": [{"pattern": "allowance fixture turn", "model": "general"}],
            "classifier": {"enabled": False}, "cache": {"enabled": False}, "affinity": {"mode": "off"},
            "economics": {
                "mode": "observe", "admission": [],
                "scopes": {"quota": {"kind": "provider", "provider": "openai-codex"},
                           "manual": {"kind": "model", "model": "fake/healthy"}},
                "sources": [{"id": "manual", "scopeRef": "manual", "authority": "declared"}],
                "observations": [{"sourceId": "manual", "scopeRef": "manual", "billing": "subscription",
                    "observedAt": 1, "expiresAt": 2, "revision": 1,
                    "windows": [{"id": "day", "period": {"id": "p1", "sequence": 1}, "unit": "ratio", "remaining": 0.8}]}],
                "dimout": {"mode": "observe", "tiers": {
                    "general": {"scopeRef": "quota", "alternatives": ["fake/healthy"]},
                    "quick": {"scopeRef": "manual", "windowId": "day", "alternatives": ["fake/classifier"]},
                }},
            },
        }
        captures = [
        ("startup", True, []),
        ("dimout-automatic-recovery", True, [], automatic_config, [], False, False, True, None, None, False, (60, 24)),
        ("dimout-automatic-recovery-wide", True, [], automatic_config, [], False, False, True, None, None, False, (WIDTH, HEIGHT)),
        ("dimout-observe", True, [(0.5, "dimout pressure witness\r")], dimout_observe_config),
        ("dimout-observe-narrow", True, [(0.5, "dimout pressure witness\r")], dimout_observe_config,
         [], False, False, True, None, None, False, (60, 24)),
        ("dimout-any-window", True, [(0.5, "dimout pressure witness\r")], dimout_any_config),
        ("dimout-any-window-narrow", True, [(0.5, "dimout pressure witness\r")], dimout_any_config,
         [], False, False, True, None, None, False, (60, 24)),
        ("fresh-physical", True, [(1.0, "quick show fresh setup works\r"), (1.0, "/bifrost inspect\r")], None, [], False, True, False, ["healthy"]),
        ("fresh-auto", True, [(1.0, "quick show fresh setup works\r")], None, [], False, True, True, ["healthy"]),
        (
            "init-refresh",
            True,
            [(0.5, "/bifrost init\r"), (2.0, "\r")],
            {
                "schemaVersion": 2,
                "strategy": "first",
                "models": {"general": ["manual/keep"]},
                "rules": [{"pattern": "retain rule", "model": "general"}],
                "tierPolicies": {"general": {"fallbackTiers": []}},
                "classifier": {
                    "enabled": False,
                    "backend": "prompt",
                    "model": "fake/classifier",
                    "criteria": {"general": "keep this criterion"},
                },
                "customSetting": {"preserve": True},
            },
            [],
            False,
        ),
        (
            "allowance-recovery",
            True,
            [(1.0, "switch to a healthy model after the usage limit\r")],
            {
                "strategy": "first",
                "categoryStrategies": {"general": "first"},
                "classifier": {"enabled": False},
                "models": {"general": ["fake/usage-exhausted", "fake-backup/healthy"]},
                "reliability": {"retryOnAllowanceExhausted": True},
            },
        ),
        (
            "native-failover-success", True, [(1.0, "native retry demonstration\r")],
            {"strategy": "first", "categoryStrategies": {"general": "first"},
             "models": {"general": ["fake/fail", "fake-backup/healthy"]},
             "reliability": {"failureThreshold": 3, "retryOnAllowanceExhausted": False}},
            ["fail"], False, False, False, None, None, False, (60, 24),
        ),
        (
            "native-failover-exhausted", True, [(1.0, "native retry without another model\r")],
            {"strategy": "first", "categoryStrategies": {"general": "first"},
             "models": {"general": ["fake/fail"]},
             "reliability": {"failover": True, "failureThreshold": 3, "retryOnAllowanceExhausted": False}},
            ["fail"],
        ),
        (
            "native-failover-cancelled", True, [(1.0, "stop this native retry\r")],
            {"schemaVersion": 2, "strategy": "first", "categoryStrategies": {"general": "first"},
             "models": {"general": ["fake/fail", "fake-backup/healthy"]},
             "affinity": {"mode": "retain-within-tier"},
             "reliability": {"failover": True, "failureThreshold": 3, "retryOnAllowanceExhausted": False}},
            ["fail"],
        ),
        ("dashboard", True, [(1.0, "/bifrost\r")]),
        ("dashboard-scrolled", True, [(0.5, "/bifrost\r"), (0.5, "\x1b[B" * 11)]),
        ("dashboard-selected", True, [(0.5, "/bifrost\r"), (0.5, "\x1b[B" * 11), (0.5, "\r"), (0.5, "\r")]),
        ("dashboard-cancelled", True, [(0.5, "/bifrost\r"), (0.5, "\x1b[B" * 11), (0.5, "\x1b"), (0.5, "picker-returned-control")]),
        ("notice-collapsed", True, [(0.5, "/fixture-notice\r")], None, (), False, False, False, None, None, False, (60, 24)),
        ("notice-expanded", True, [(0.5, "/fixture-notice\r"), (0.5, "\x0f")], None, (), False, False, False, None, None, False, (60, 24)),
        ("classifier-select-provider", True,
         [(0.5, "/bifrost classifier\r"), (0.5, "\x1b[B\x1b[B\r"), (0.5, "zzzzzz"), (0.5, "\r"), (0.5, "\x15"), (0.5, "class-b"), (0.5, "\r"), (0.5, "route this request\r")],
         {"classifier": {"enabled": True, "backend": "prompt", "criteria": {"general": "General work"}}}, (), False, False, True),
        ("classifier-clear-pin", True,
         [(0.5, "/bifrost classifier\r"), (0.5, "\x1b[B\x1b[B\r"), (0.5, "\r"), (0.5, "route this request\r")],
         {"classifier": {"enabled": True, "backend": "pi-native", "piNative": {"model": "fixture-class-b/fixture-model"}, "criteria": {"general": "General work"}}}, (), False, False, True),
        ("classifier-search", True, [(0.5, "/bifrost classifier\r"), (0.5, "\x1b[B\x1b[B\r"), (0.5, "class-b")]),
        ("classifier-search-empty", True, [(0.5, "/bifrost classifier\r"), (0.5, "\x1b[B\x1b[B\r"), (0.5, "zzzzzz")]),
        ("classifier-picker", True, [(0.5, "/bifrost classifier\r")], {"classifier": {"enabled": False, "backend": "prompt"}}),
        ("classifier-auto-pick-empty", True, [(0.5, "/bifrost classifier\r"), (0.5, "\x1b[B\x1b[B\r")], {"classifier": {"enabled": False, "backend": "prompt"}}),
        (
            "classifier-status",
            True,
            [(0.5, "/bifrost classifier status\r")],
            {"classifier": {"enabled": True, "backend": "typesafe", "fallback": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
        ),
        (
            "classifier-status-narrow",
            True,
            [(0.5, "/bifrost classifier status\r")],
            {"classifier": {"enabled": True, "backend": "typesafe", "fallback": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
            [],
            False,
            False,
            False,
            None,
            None,
            False,
            (60, 36),
        ),
        (
            "classifier-test",
            True,
            [(0.5, "/bifrost classifier test\r"), (1.0, "")],
            {"classifier": {"enabled": True, "backend": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
        ),
        (
            "classifier-test-context",
            True,
            [(0.5, "/bifrost classifier test context\r"), (1.0, "")],
            d04_context_config,
            [],
            False,
            False,
            True,
        ),
        (
            "classifier-test-context-denied",
            True,
            [(0.5, "/bifrost classifier test context\r"), (1.0, "")],
            {"classifier": {"enabled": True, "backend": "typesafe", "fallback": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
        ),
        (
            "classifier-test-narrow",
            True,
            [(0.5, "/bifrost classifier test\r"), (1.0, "")],
            {"classifier": {"enabled": True, "backend": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
            [],
            False,
            False,
            False,
            None,
            None,
            False,
            (60, 36),
        ),
        (
            "classifier-test-context-narrow",
            True,
            [(0.5, "/bifrost classifier test context\r"), (1.0, "")],
            context_test_narrow_config,
            [],
            False,
            False,
            True,
            None,
            None,
            False,
            (60, 36),
        ),
        ("direct-context-wide", True, [], direct_context_config, [], False, False, True, None, None, False, (120, 40)),
        ("direct-context-narrow", True, [], direct_context_config, [], False, False, True, None, None, False, (60, 36)),
        ("d04-context-wide", True, [], d04_context_config, [], False, False, True, None, None, False, (120, 40)),
        ("d04-context-narrow", True, [], d04_context_config, [], False, False, True, None, None, False, (60, 36)),
        (
            "classifier-runtime-invalid",
            True,
            [(0.5, "/bifrost classifier on\r"), (0.5, "/bifrost classifier status\r"), (0.5, "hello\r")],
            {"classifier": {"enabled": True, "backend": "typesafe", "fallback": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
            [], False, False, False, None, "{invalid json",
        ),
        ("config-agent-renderer", True, [(1.0, "inspect configuration\r")], {"models": {"general": ["fake/config-renderer"]}, "categoryStrategies": {"general": "first"}}, ["config-renderer"], False, False, False, None, None, True),
        ("config-agent-renderer-narrow", True, [(1.0, "inspect configuration\r")], {"models": {"general": ["fake/config-renderer"]}, "categoryStrategies": {"general": "first"}}, ["config-renderer"], False, False, False, None, None, True, (60, 24)),
        ("config-agent-renderer-expanded", True, [(1.0, "inspect configuration\r"), (2.0, "\x0f"), (0.5, "\x1b[5~")], {"models": {"general": ["fake/config-renderer"]}, "categoryStrategies": {"general": "first"}}, ["config-renderer"], False, False, False, None, None, True, (60, 24)),
        ("config-agent-renderer-failure", True, [(1.0, "apply with stale proposal\r")], {"models": {"general": ["fake/config-renderer-failure"]}, "categoryStrategies": {"general": "first"}}, ["config-renderer-failure"], False, False, False, None, None, True, (60, 24)),
        ("validate", True, [(0.5, "/bifrost validate\r")]),
        ("inspect", True, [(0.5, "/bifrost inspect\r")]),
        ("inspect-expanded", True, [(0.5, "/bifrost inspect\r"), (0.5, "\r")]),
        ("inspect-config", True, [(0.5, "/bifrost inspect\r"), (0.5, "j\r"), (0.5, "jjjj\r")]),
        ("inspect-escape", True, [(0.5, "/bifrost inspect\r"), (0.5, "\x1b"), (0.5, "escape-check")]),
        ("inspect-report", True, [(0.5, "/bifrost inspect\r"), (0.5, "jj\r")]),
        ("inspect-narrow", True, [(0.5, "/bifrost inspect\r"), (0.5, "\r")], None, [], False, False, False, None, None, False, (60, 24)),
        ("inspect-short", True, [(0.5, "/bifrost inspect\r")], None, [], False, False, False, None, None, False, (60, 12)),
        ("inspect-short-expanded", True, [(0.5, "/bifrost inspect\r"), (0.5, "\rjj")], None, [], False, False, False, None, None, False, (60, 12)),
        ("inspect-narrow-scrolled", True, [(0.5, "/bifrost inspect\r"), (0.5, "jj\r"), (0.5, "jjj\r"), (0.5, "\x1b[6~")], None, [], False, False, False, None, None, False, (60, 24)),
        (
            "inspect-reserve",
            True,
            [(0.5, "/bifrost inspect\r"), (0.5, "jj\r"), (0.5, "jjjj\r")],
            {
                "schemaVersion": 2,
                "models": {"general": ["fake/healthy"], "quick": ["fake/healthy"]},
                "economics": {
                    "mode": "observe",
                    "scopes": {"example-provider": {"kind": "provider", "provider": "example"}},
                    "sources": [{"id": "manual-estimate", "scopeRef": "example-provider", "authority": "estimated"}],
                    "admission": [{"id": "monthly-reserve", "scopeRef": "example-provider", "windowId": "monthly", "reserveRatio": 0.15, "unknown": "ignore"}],
                    "dimout": {
                        "enabled": True,
                        "tiers": {
                            "general": {"scopeRef": "example-provider", "windowId": "monthly", "alternatives": ["example/other"]},
                            "quick": {"scopeRef": "example-provider", "windowId": "monthly", "alternatives": ["example/other"]},
                        },
                    },
                    "observations": [],
                },
            },
        ),
        ("preview", True, [(0.5, "/bifrost classifier off\r"), (0.5, "/bifrost preview hello\r"), (0.5, "\x1b"), (0.5, "physical retention must be rejected\r")], {"schemaVersion": 2, "affinity": {"mode": "sticky"}}),
        ("preview-trace", True, [(0.5, "/bifrost classifier off\r"), (0.5, "/bifrost preview --trace hello\r")], None, [], False, False, True),
        (
            "strict-no-route",
            True,
            [(0.5, "restricted keep this text\r")],
            {
                "schemaVersion": 2,
                "classifier": {"enabled": False},
                "default": "general",
                "models": {"general": ["gemma4:12b-mlx"], "restricted": ["missing-strict-model"]},
                "rules": [{"pattern": "restricted", "model": "restricted"}],
                "tierPolicies": {"restricted": {"fallbackTiers": []}},
            },
        ),
        (
            "strict-no-route-pending-inspect",
            True,
            [(0.5, "restricted keep this text\r"), (0.5, "\x03"), (0.5, "/bifrost inspect\r")],
            {
                "schemaVersion": 2,
                "classifier": {"enabled": False},
                "default": "general",
                "models": {"general": ["fake/healthy"], "restricted": ["missing-strict-model"]},
                "rules": [{"pattern": "restricted", "model": "restricted"}],
                "tierPolicies": {"restricted": {"fallbackTiers": []}},
            },
        ),
        ("preview-dismiss", True, [(0.5, "/bifrost classifier off\r"), (0.5, "/bifrost preview hello\r"), (0.5, "\x1b")]),
        ("disabled", False, []),
        (
            "classify",
            True,
            [(1.0, "hello\r")],
            {"classifier": {"enabled": True, "backend": "prompt", "model": "fake/classifier", "fallbackToRegex": True}},
        ),
        (
            "classifier-degradation",
            True,
            [(1.0, "hello\r")],
            {"classifier": {
                "enabled": True,
                "backend": "pi-native",
                "piNative": {"model": "fake/not-a-classifier"},
                "fallback": "prompt",
                "model": "fake/classifier",
            }},
        ),
        ("pinned", True, [(1.0, "\x10")]),
        (
            "auto-large-pool",
            True,
            [(1.0, "route through the large model pool\r")],
            {
                "strategy": "first",
                "categoryStrategies": {"general": "first"},
                "classifier": {"enabled": False},
                "models": {"general": [f"fake/pool-{index:03d}" for index in range(513)]},
                "debug": {"enabled": True},
            },
            [f"pool-{index:03d}" for index in range(513)],
        ),
        (
            "reload-invalid-economics",
            True,
            [(0.5, "/bifrost reload\r"), (0.5, "hello after rejected reload\r")],
            {"classifier": {"enabled": False}, "debug": {"enabled": True}},
            [],
            True,
        ),
        # The shipped bifrost_config probe consent dialog on a narrow terminal.
        # Tools stay enabled so the scripted model can call the real tool; the
        # window is the smallest size the suite drives (60x24).
        (
            "probe-consent-narrow",
            True,
            [(1.5, "check the probe setup\r")],
            {
                "classifier": {"enabled": False},
                # The routed model is the one that calls bifrost_config, so the
                # consent dialog is what the capture shows. The pool mirrors the
                # fake provider's CONSENT_POOL: probeTargets only plans models that
                # exist in the catalog, so the fixture must register every id.
                "models": {
                    tier: [f"fake/{model}" for model in CONSENT_POOL]
                    for tier in ("quick", "general", "frontier")
                },
            },
            CONSENT_POOL,
            False,
            False,
            False,
            None,
            None,
            True,
            (60, 24),
        ),
    ]
        shards = shard_count()
        index = shard_index(shards)
        if index < 0 and shards > 1:
            # The shard processes rebuild the same capture list and take
            # disjoint slices of it, so each publishes only its own outputs.
            result = run_shards(shards, cancel)
            if result == 0:
                consolidate_interaction_evidence()
            return result
        selected = captures if shards == 1 else captures[index::shards]
        if not selected:
            print(f"[ui-smoke] shard {index + 1}/{shards} owns no captures")
        results = run_captures(selected, cancel, workers=1 if shards > 1 else 2)
        if shards == 1:
            consolidate_interaction_evidence()
        print("[ui-smoke] done")
        for p in results:
            print(p)
        return 0
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    raise SystemExit(main())
