#!/usr/bin/env python3
from __future__ import annotations

import fcntl
import json
import os
import pty
import re
import select
import signal
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "screenshots" / "ui-smoke"
PI = os.environ.get("PI_BIN") or str(ROOT / "node_modules" / ".bin" / "pi")
FAKE_SERVER = ROOT / "scripts" / "fake-provider-server.mjs"
OUTBOUND_GUARD = ROOT / "scripts" / "test-outbound-guard.cjs"
FAKE_PORT: int | None = None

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


def start_fake_provider() -> tuple[subprocess.Popen[str], int]:
    proc = subprocess.Popen(
        ["node", str(FAKE_SERVER)],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        cwd=str(ROOT),
    )
    assert proc.stdout is not None
    ready, _, _ = select.select([proc.stdout], [], [], 10)
    if not ready:
        stop_process(proc)
        raise TimeoutError("local fake provider did not start within 10 seconds")
    try:
        payload = json.loads(proc.stdout.readline())
        port = payload.get("port")
        if not isinstance(port, int):
            raise ValueError("fake provider did not report a local port")
        return proc, port
    except Exception:
        stop_process(proc)
        raise


def stop_process(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=2)


CONTROL_TIMEOUT = 3.0
CONTROL_READY_TIMEOUT = 5.0


@dataclass
class ProcessGroupOwner:
    """Lifetime-bound ownership anchor for a supervised process group.

    The sentinel is a supervisor process in the owned session+process group.
    While the supervisor is alive in that group, the PGID cannot be reused.
    Destructive group-wide signals are issued by the supervisor against its own
    process group through a private control channel, not by the parent using a
    cached external PGID.
    """

    pgid: int
    sentinel: subprocess.Popen[bytes]
    control_fd: int | None = None
    control_buffer: bytearray | None = None

    def __post_init__(self) -> None:
        if self.control_buffer is None:
            self.control_buffer = bytearray()


class SupervisorControlError(RuntimeError):
    """Raised when supervisor control-channel communication fails."""


def close_process_group_control(owner: ProcessGroupOwner) -> None:
    fd = owner.control_fd
    owner.control_fd = None
    if fd is None:
        return
    with suppress(OSError):
        os.close(fd)


def _control_deadline(timeout: float) -> float:
    return time.monotonic() + timeout


def send_supervisor_command(
    owner: ProcessGroupOwner, command: dict[str, Any], *, timeout: float = CONTROL_TIMEOUT
) -> dict[str, Any]:
    """Send one JSON command to the supervisor and wait for one JSON response.

    Fails closed on broken pipe, EOF, invalid response, timeout, or missing ack.
    """
    fd = owner.control_fd
    if fd is None:
        raise SupervisorControlError("supervisor control channel unavailable")
    if owner.sentinel.poll() is not None:
        raise SupervisorControlError("supervisor is not running")

    payload = (json.dumps(command, separators=(",", ":")) + "\n").encode()
    deadline = _control_deadline(timeout)
    total_sent = 0
    while total_sent < len(payload):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise SupervisorControlError("supervisor control command timed out")
        try:
            _, writable, _ = select.select([], [fd], [], remaining)
        except (OSError, ValueError) as exc:
            raise SupervisorControlError(f"supervisor control write select failed: {exc}") from exc
        if not writable:
            continue
        try:
            sent = os.write(fd, payload[total_sent:])
        except BrokenPipeError as exc:
            raise SupervisorControlError("supervisor control channel broken pipe") from exc
        except OSError as exc:
            raise SupervisorControlError(f"supervisor control write failed: {exc}") from exc
        if sent <= 0:
            raise SupervisorControlError("supervisor control write failed")
        total_sent += sent

    buf = owner.control_buffer
    if buf is None:
        buf = bytearray()
        owner.control_buffer = buf
    while True:
        if b"\n" in buf:
            line, _, rest = buf.partition(b"\n")
            owner.control_buffer = bytearray(rest)
            try:
                response = json.loads(line.decode("utf-8", "replace"))
            except Exception as exc:
                raise SupervisorControlError(f"invalid supervisor response: {exc}") from exc
            if not isinstance(response, dict):
                raise SupervisorControlError("invalid supervisor response")
            if "ok" not in response:
                raise SupervisorControlError("supervisor response missing ok")
            return response

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise SupervisorControlError("supervisor control acknowledgment timed out")
        try:
            readable, _, _ = select.select([fd], [], [], remaining)
        except (OSError, ValueError) as exc:
            raise SupervisorControlError(f"supervisor control read select failed: {exc}") from exc
        if not readable:
            continue
        try:
            chunk = os.read(fd, 4096)
        except OSError as exc:
            raise SupervisorControlError(f"supervisor control read failed: {exc}") from exc
        if not chunk:
            raise SupervisorControlError("supervisor control channel EOF")
        buf.extend(chunk)
        if len(buf) > 65536:
            raise SupervisorControlError("supervisor control response too large")


def supervisor_cleanup_command(
    owner: ProcessGroupOwner, *, term_timeout: float, kill_timeout: float
) -> dict[str, Any]:
    timeout = max(CONTROL_TIMEOUT, term_timeout + kill_timeout + 2.0)
    return send_supervisor_command(
        owner,
        {
            "cmd": "cleanup",
            "term_timeout": term_timeout,
            "kill_timeout": kill_timeout,
        },
        timeout=timeout,
    )


def process_group_members(pgid: int, *, sentinel_pid: int | None = None) -> set[int] | None:
    """Return PIDs currently in pgid, or None when membership cannot be verified.

    Fails closed on malformed output, enumeration errors, or evidence that
    contradicts a live sentinel's known membership in the owned group.
    """
    try:
        result = subprocess.run(
            ["ps", "-o", "pid=", "-g", str(pgid)],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            if sentinel_pid is not None:
                return None
            return set()
        except (PermissionError, OSError):
            return None
        return None

    members: set[int] = set()
    saw_nonempty = False
    for raw_line in result.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        saw_nonempty = True
        if not line.isdigit():
            return None
        pid = int(line)
        if pid <= 0:
            return None
        members.add(pid)

    if not saw_nonempty:
        return None if sentinel_pid is not None else set()
    if sentinel_pid is not None and sentinel_pid not in members:
        return None
    return members


def process_group_owned(owner: ProcessGroupOwner) -> bool:
    """True only while our sentinel handle still anchors the original PGID."""
    if owner.sentinel.poll() is not None:
        return False
    try:
        return os.getpgid(owner.sentinel.pid) == owner.pgid
    except ProcessLookupError:
        return False
    except OSError:
        return False


def _pidfd_identity(pidfd: int) -> int | None:
    """Return the process ID bound to a pidfd, or None when unverifiable."""
    try:
        with open(f"/proc/self/fdinfo/{pidfd}", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("Pid:"):
                    value = line.split(":", 1)[1].strip()
                    if value.isdigit():
                        return int(value)
                    return None
    except (OSError, ValueError):
        return None
    return None


def identity_safe_kill(pid: int, sig: signal.Signals, owner: ProcessGroupOwner) -> tuple[bool, str]:
    """Signal a process through a lifetime-bound identity handle when available.

    On Linux, uses pidfd_open + pidfd_send_signal. A pidfd is a stable reference
    to the ORIGINAL process identity; it is NOT a reservation of the numeric PID
    after that process terminates and is reaped. Membership evidence gathered by
    numeric PID is only advisory and can be stale; the safety property comes
    from signaling the same pidfd that was validated, not from PID reservation.
    If the original process has terminated, signaling reports termination rather
    than redirecting to whatever process later uses that numeric PID. PID
    recycling before handle acquisition is handled by validating the handle-bound
    identity; recycling after acquisition cannot redirect pidfd_send_signal;
    supervisor/ownership loss and unverifiable membership fail closed. On
    platforms without pidfd primitives, fails closed rather than signaling a
    reusable numeric PID.
    """
    pidfd_open = getattr(os, "pidfd_open", None)
    pidfd_send_signal = getattr(signal, "pidfd_send_signal", None)
    if pidfd_open is None or pidfd_send_signal is None:
        return False, "identity-safe process signaling unavailable on this platform"

    pidfd: int | None = None
    try:
        pidfd = os.pidfd_open(pid, 0)
    except ProcessLookupError:
        return True, "process already terminated"
    except OSError as exc:
        return False, f"pidfd_open failed: {exc}"

    try:
        actual_pid = _pidfd_identity(pidfd)
        if actual_pid is None:
            return False, "pidfd identity could not be verified"
        if not process_group_owned(owner):
            return False, "process-group ownership lost before signaling"
        try:
            actual_pgid = os.getpgid(actual_pid)
        except ProcessLookupError:
            return True, "process already terminated"
        except OSError as exc:
            return False, f"getpgid failed for pidfd process: {exc}"
        if actual_pgid != owner.pgid:
            return False, "pidfd process is not in owned process group"
        if not process_group_owned(owner):
            return False, "process-group ownership lost before signaling"
        try:
            signal.pidfd_send_signal(pidfd, sig)
        except ProcessLookupError:
            return True, "process already terminated"
        except OSError as exc:
            return False, f"pidfd_send_signal failed: {exc}"
        return True, "signal sent"
    finally:
        if pidfd is not None:
            with suppress(OSError):
                os.close(pidfd)


def supervisor_cleanup(
    owner: ProcessGroupOwner, *, term_timeout: float = 3.0, kill_timeout: float = 2.0
) -> tuple[bool, str]:
    """Ask the supervisor to clean up its own process group.

    Group-wide destructive signaling originates inside the supervisor, which is a
    member of the owned process group. The parent never sends destructive
    killpg() to a cached external PGID through this path.
    """
    if not process_group_owned(owner):
        return False, "process-group ownership lost before cleanup"
    try:
        response = supervisor_cleanup_command(owner, term_timeout=term_timeout, kill_timeout=kill_timeout)
    except SupervisorControlError as exc:
        return False, f"supervisor control failed: {exc}"
    except Exception as exc:
        return False, f"supervisor control failed: {exc}"

    ok = response.get("ok") is True
    detail = str(response.get("detail", "missing supervisor response detail"))
    if ok and detail.startswith("escalate_self_kill_required"):
        deadline = time.monotonic() + max(0.5, kill_timeout + 2.0)
        while time.monotonic() < deadline:
            if owner.sentinel.poll() is not None:
                break
            time.sleep(0.05)
        if owner.sentinel.poll() is None:
            return False, f"supervisor did not terminate after self-kill escalation: {detail}"
        members = process_group_members(owner.pgid, sentinel_pid=None)
        if members is None:
            return False, f"post-escalation membership could not be verified: {detail}"
        remaining = {pid for pid in members if pid > 0}
        if remaining:
            return False, f"descendants survived after supervisor self-kill escalation (remaining={sorted(remaining)[:5]})"
        return True, f"group empty after supervisor self-kill escalation: {detail}"
    if ok:
        return True, detail
    return False, detail


def release_process_group_owner(owner: ProcessGroupOwner) -> tuple[bool, str]:
    """Release the supervisor and verify it has terminated.

    Prefer a private shutdown command over external signaling. If the control
    channel is unavailable, fail closed: deleting fixtures after an unverified
    supervisor shutdown is unsafe.
    """
    if owner.sentinel.poll() is not None:
        close_process_group_control(owner)
        return True, "sentinel already terminated"

    # Preferred path: ask supervisor to exit after cleanup protocol.
    try:
        response = send_supervisor_command(owner, {"cmd": "shutdown"}, timeout=CONTROL_TIMEOUT)
        if response.get("ok") is not True:
            detail = str(response.get("detail", "shutdown rejected"))
            close_process_group_control(owner)
            return False, f"supervisor shutdown failed: {detail}"
    except SupervisorControlError as exc:
        close_process_group_control(owner)
        return False, f"supervisor shutdown failed: {exc}"
    except Exception as exc:
        close_process_group_control(owner)
        return False, f"supervisor shutdown failed: {exc}"

    try:
        owner.sentinel.wait(timeout=2)
    except subprocess.TimeoutExpired:
        close_process_group_control(owner)
        return False, "sentinel did not terminate after shutdown command"
    except OSError as exc:
        close_process_group_control(owner)
        return False, f"sentinel wait failed: {exc}"
    finally:
        close_process_group_control(owner)

    if owner.sentinel.poll() is None:
        return False, "sentinel termination could not be verified"
    return True, "sentinel terminated"


def stop_process_group(
    owner: ProcessGroupOwner | None,
    *,
    term_timeout: float = 3.0,
    kill_timeout: float = 2.0,
    poll_interval: float = 0.05,
) -> tuple[bool, str]:
    """Stop a supervised process group through supervisor-originated signaling.

    Returns (ok, detail). Caller must preserve fixtures and fail when not ok.
    The supervisor belongs to the owned process group and issues group-wide
    destructive signals against its own PGID after receiving a control command.
    The parent verifies cleanup postconditions independently before authorizing
    fixture deletion.
    """
    if owner is None:
        return False, "process-group ownership was not established; cleanup cannot be verified"

    def non_sentinel_members() -> set[int] | None:
        members = process_group_members(owner.pgid, sentinel_pid=None)
        if members is None:
            return None
        members.discard(owner.sentinel.pid)
        return {pid for pid in members if pid > 0}

    def wait_empty(timeout: float) -> tuple[bool, str]:
        deadline = time.monotonic() + timeout
        last = "not observed"
        while time.monotonic() < deadline:
            remaining = non_sentinel_members()
            if remaining is None:
                return False, "process-group membership could not be verified"
            if not remaining:
                return True, "process group empty"
            last = f"remaining={sorted(remaining)[:5]}"
            time.sleep(poll_interval)
        remaining = non_sentinel_members()
        if remaining is None:
            return False, "process-group membership could not be verified"
        if not remaining:
            return True, "process group empty"
        return False, f"descendants survived in owned process group (pgid={owner.pgid}, remaining={sorted(remaining)[:5]})"

    if not process_group_owned(owner):
        return False, "process-group ownership lost before cleanup"

    ok, detail = supervisor_cleanup(owner, term_timeout=term_timeout, kill_timeout=kill_timeout)
    if not ok:
        # Do not send external destructive signals as fallback. Preserve fixture.
        return False, f"supervisor cleanup failed: {detail} (pgid={owner.pgid})"

    # Independently verify postcondition; supervisor report is not sufficient.
    verified, verify_detail = wait_empty(max(0.5, kill_timeout))
    if not verified:
        return False, f"cleanup verification failed: {verify_detail}; supervisor={detail}"
    return True, detail

def cleanup_capture(
    *,
    owner: ProcessGroupOwner | None,
    master: int | None,
    stop: threading.Event | None,
    tmp_path: Path,
    name: str,
    body_error: BaseException | None,
    stop_group=stop_process_group,
    release_owner=release_process_group_owner,
    remove_tree=shutil.rmtree,
) -> None:
    """Finalize a capture: stop owned group, close PTY, verify sentinel, then delete.

    Preservation is the default until cleanup is positively verified. Descendant
    cleanup, sentinel shutdown verification, and fixture removal are all required
    before deletion. Unexpected cleanup exceptions are treated as verification
    failures, not as permission to delete the fixture.
    """
    if stop is not None:
        stop.set()
    cleanup_ok = False
    cleanup_detail = "cleanup not attempted"
    cleanup_error: BaseException | None = None
    sentinel_ok = True
    sentinel_detail = "sentinel not present"
    sentinel_error: BaseException | None = None

    try:
        cleanup_ok, cleanup_detail = stop_group(owner)
    except BaseException as exc:
        cleanup_ok = False
        cleanup_detail = f"cleanup exception: {exc}"
        cleanup_error = exc

    with suppress(OSError):
        if master is not None:
            os.close(master)

    if owner is not None:
        try:
            sentinel_ok, sentinel_detail = release_owner(owner)
        except BaseException as exc:
            sentinel_ok = False
            sentinel_detail = f"sentinel release exception: {exc}"
            sentinel_error = exc
    else:
        sentinel_ok = True
        sentinel_detail = "sentinel not present"

    verified = cleanup_ok and sentinel_ok
    if cleanup_ok and not sentinel_ok:
        cleanup_detail = f"sentinel shutdown not verified: {sentinel_detail}"

    fixture_preserved = True
    if verified:
        try:
            remove_tree(tmp_path)
            fixture_preserved = False
        except Exception as exc:
            verified = False
            cleanup_detail = f"fixture removal failed: {exc}"
            fixture_preserved = tmp_path.exists()

    if not verified:
        fixture_preserved = tmp_path.exists()
        preserved_msg = (
            f"; fixture preserved at {tmp_path}"
            if fixture_preserved
            else "; fixture preservation could not be confirmed"
        )
        error = RuntimeError(f"ui-smoke cleanup failed for {name}: {cleanup_detail}{preserved_msg}")
        primary = cleanup_error if cleanup_error is not None else sentinel_error
        if primary is not None:
            raise error from primary
        if body_error is not None:
            raise error from body_error
        raise error


def fake_stats(port: int) -> dict[str, object]:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/_stats", timeout=1) as response:
        return json.loads(response.read())


def set_generation_gate(port: int, action: str, model: str) -> None:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/_generation-gate/{action}?model={model}", method="POST",
    )
    with urllib.request.urlopen(request, timeout=2) as response:
        result = json.loads(response.read())
    if result.get("held") != (action == "hold"):
        raise AssertionError(f"generation gate did not {action} {model}: {result}")


def wait_for_model_attempts(port: int, before: dict[str, int], models: tuple[str, ...], timeout: float = 25.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            stats = fake_stats(port)
            attempts = stats.get("attempts", {})
            if isinstance(attempts, dict) and all(int(attempts.get(model, 0)) > before.get(model, 0) for model in models):
                return
        except (OSError, urllib.error.URLError, ValueError):
            pass
        time.sleep(0.1)
    raise TimeoutError(f"expected bounded fake-provider requests were not observed for {', '.join(models)}")


def wait_for_closed_alternate(port: int, start: int, timeout: float = 25.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        requests = fake_stats(port)["stats"][start:]
        held = [entry for entry in requests if entry["kind"] == "generation"
                and entry["provider"] == "fake-backup" and entry["model"] == "healthy"]
        if len(held) == 1 and held[0].get("clientClosed") and not held[0].get("completed"):
            return
        time.sleep(0.1)
    raise AssertionError("Escape did not close the held alternate without completing")


def wait_for_provider_request(port: int, provider: str, model: str, timeout: float = 25.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            requests = fake_stats(port).get("stats", [])
            if isinstance(requests, list) and any(
                isinstance(request, dict) and request.get("provider") == provider and request.get("model") == model
                for request in requests
            ):
                return
        except (OSError, urllib.error.URLError, ValueError):
            pass
        time.sleep(0.1)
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


PI_WRAPPER = r"""
import errno, fcntl, json, os, select, signal, subprocess, sys, time


def _send(ctrl_fd, obj):
    try:
        os.write(ctrl_fd, (json.dumps(obj, separators=(",", ":")) + "\n").encode())
        return True
    except OSError:
        return False


def _read_command(ctrl_fd, buffer):
    try:
        chunk = os.read(ctrl_fd, 4096)
    except OSError:
        return buffer, "error", None
    if not chunk:
        return buffer, "eof", None
    buffer += chunk
    if b"\n" not in buffer:
        if len(buffer) > 65536:
            return buffer, "error", None
        return buffer, "pending", None
    line, buffer = buffer.split(b"\n", 1)
    try:
        cmd = json.loads(line.decode("utf-8", "replace"))
    except Exception:
        return buffer, "bad", None
    if not isinstance(cmd, dict):
        return buffer, "bad", None
    return buffer, "ok", cmd


def _group_members():
    pgid = os.getpgrp()
    self_pid = os.getpid()
    try:
        result = subprocess.run(
            ["ps", "-o", "pid=", "-g", str(pgid)],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, f"membership enumeration failed: {exc}", pgid, self_pid
    if result.returncode != 0:
        return None, "membership enumeration failed", pgid, self_pid
    members = []
    for raw_line in result.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if not line.isdigit():
            return None, "membership enumeration malformed", pgid, self_pid
        pid = int(line)
        if pid <= 0:
            return None, "membership enumeration malformed", pgid, self_pid
        members.append(pid)
    if self_pid not in members:
        return None, "supervisor not present in own process group", pgid, self_pid
    return sorted(set(members)), "ok", pgid, self_pid


def _kill_non_self_pidfd(sig):
    pidfd_open = getattr(os, "pidfd_open", None)
    pidfd_send_signal = getattr(signal, "pidfd_send_signal", None)
    if pidfd_open is None or pidfd_send_signal is None:
        return False, "identity-safe escalation unavailable on this platform"
    members, detail, pgid, self_pid = _group_members()
    if members is None:
        return False, detail
    failures = []
    for pid in members:
        if pid == self_pid:
            continue
        fd = None
        try:
            fd = os.pidfd_open(pid, 0)
        except ProcessLookupError:
            continue
        except OSError as exc:
            failures.append(f"pid {pid}: pidfd_open failed: {exc}")
            continue
        try:
            try:
                actual_pgid = os.getpgid(pid)
            except ProcessLookupError:
                continue
            except OSError as exc:
                failures.append(f"pid {pid}: getpgid failed: {exc}")
                continue
            if actual_pgid != pgid:
                failures.append(f"pid {pid}: not in owned process group")
                continue
            try:
                signal.pidfd_send_signal(fd, sig)
            except ProcessLookupError:
                continue
            except OSError as exc:
                failures.append(f"pid {pid}: pidfd_send_signal failed: {exc}")
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
    if failures:
        return False, "; ".join(failures[:5])
    return True, "signals sent"


def _non_self_members():
    members, detail, _pgid, self_pid = _group_members()
    if members is None:
        return None, detail
    remaining = [pid for pid in members if pid != self_pid]
    return remaining, "ok"


def _wait_non_self_empty(timeout):
    deadline = time.monotonic() + max(0.0, float(timeout))
    last_detail = "not observed"
    while True:
        remaining, detail = _non_self_members()
        if remaining is None:
            return False, detail
        if not remaining:
            return True, "group empty"
        last_detail = f"remaining={remaining[:5]}"
        if time.monotonic() >= deadline:
            return False, last_detail
        time.sleep(0.05)


def _cleanup_command(cmd):
    term_timeout = cmd.get("term_timeout", 3.0)
    kill_timeout = cmd.get("kill_timeout", 2.0)
    try:
        term_timeout = float(term_timeout)
        kill_timeout = float(kill_timeout)
    except Exception:
        return False, "invalid timeout", False, False

    try:
        os.killpg(os.getpgrp(), signal.SIGTERM)
    except ProcessLookupError as exc:
        return False, f"group SIGTERM failed: {exc}", False, False
    except PermissionError as exc:
        return False, f"group SIGTERM failed: {exc}", False, False
    except OSError as exc:
        return False, f"group SIGTERM failed: {exc}", False, False

    empty, detail = _wait_non_self_empty(term_timeout)
    if empty:
        return True, "group empty after SIGTERM", False, False

    escalate_ok, escalate_detail = _kill_non_self_pidfd(signal.SIGKILL)
    if not escalate_ok:
        if "identity-safe escalation unavailable on this platform" in escalate_detail:
            return (
                True,
                "escalate_self_kill_required: identity-safe escalation unavailable on this platform",
                False,
                True,
            )
        return False, f"escalation failed: {escalate_detail}; term_wait={detail}", False, False

    empty, kill_detail = _wait_non_self_empty(kill_timeout)
    if empty:
        return True, "group empty after SIGKILL", False, False
    return False, f"descendants survived: {kill_detail}", False, False


def _handle_command(cmd):
    if not isinstance(cmd, dict):
        return False, "invalid command", False, False
    name = cmd.get("cmd")
    if name == "ping":
        return True, "pong", False, False
    if name == "shutdown":
        return True, "shutdown", True, False
    if name == "cleanup":
        return _cleanup_command(cmd)
    return False, f"unknown command: {name!r}", False, False


def main():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    cmd = json.loads(sys.argv[1])
    ctrl_fd = int(sys.argv[2])
    try:
        os.set_inheritable(ctrl_fd, False)
    except OSError:
        pass
    try:
        flags = fcntl.fcntl(ctrl_fd, fcntl.F_GETFD)
        fcntl.fcntl(ctrl_fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)
    except OSError:
        pass

    child = subprocess.Popen(cmd, stdin=0, stdout=1, stderr=2, close_fds=False)
    _send(ctrl_fd, {"ok": True, "detail": "ready", "supervisor_pid": os.getpid(), "pgid": os.getpgrp()})

    buffer = b""
    should_exit = False
    self_kill_after_ack = False
    while not should_exit and not self_kill_after_ack:
        if child.poll() is None:
            try:
                child.wait(timeout=0)
            except subprocess.TimeoutExpired:
                pass
        try:
            readable, _, _ = select.select([ctrl_fd], [], [], 0.2)
        except OSError:
            break
        if ctrl_fd not in readable:
            continue
        buffer, status, command = _read_command(ctrl_fd, buffer)
        if status == "pending":
            continue
        if status == "eof":
            break
        if status == "error":
            _send(ctrl_fd, {"ok": False, "detail": "control channel read error"})
            break
        if status == "bad":
            _send(ctrl_fd, {"ok": False, "detail": "invalid control command"})
            continue
        ok, detail, should_exit, self_kill_after_ack = _handle_command(command)
        _send(ctrl_fd, {"ok": ok, "detail": detail})
        if self_kill_after_ack:
            try:
                time.sleep(0.05)
            except Exception:
                pass
            try:
                os.killpg(os.getpgrp(), signal.SIGKILL)
            except Exception:
                pass
            break

    try:
        if child.poll() is None:
            child.wait(timeout=0.2)
    except Exception:
        pass
    try:
        os.close(ctrl_fd)
    except OSError:
        pass
    if self_kill_after_ack:
        os._exit(137)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        try:
            sys.stderr.flush()
        except Exception:
            pass
        os._exit(1)
"""


def _wait_supervisor_ready(proc: subprocess.Popen[bytes], control_fd: int, timeout: float) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    buf = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("supervisor readiness timed out")
        if proc.poll() is not None:
            raise RuntimeError(f"supervisor exited before readiness (rc={proc.returncode})")
        try:
            readable, _, _ = select.select([control_fd], [], [], min(remaining, 0.2))
        except (OSError, ValueError) as exc:
            raise RuntimeError(f"supervisor readiness select failed: {exc}") from exc
        if not readable:
            continue
        try:
            chunk = os.read(control_fd, 4096)
        except OSError as exc:
            raise RuntimeError(f"supervisor readiness read failed: {exc}") from exc
        if not chunk:
            raise RuntimeError("supervisor control channel closed before readiness")
        buf.extend(chunk)
        if b"\n" not in buf:
            if len(buf) > 65536:
                raise RuntimeError("supervisor readiness response too large")
            continue
        line, _, rest = buf.partition(b"\n")
        try:
            msg = json.loads(line.decode("utf-8", "replace"))
        except Exception as exc:
            raise RuntimeError(f"invalid supervisor readiness message: {exc}") from exc
        if not isinstance(msg, dict) or not msg.get("ok"):
            raise RuntimeError(f"supervisor readiness failed: {msg!r}")
        if rest:
            msg["_remaining"] = bytes(rest)
        return msg


def spawn_pi(
    log_path: Path,
    cwd: Path,
    agent_dir: Path,
    provider: str = "fake",
    model: str = "healthy",
    enable_tools: bool = False,
    size: tuple[int, int] = (WIDTH, HEIGHT),
) -> tuple[subprocess.Popen[bytes], int, ProcessGroupOwner | None]:
    if not PI or not Path(PI).exists():
        raise SystemExit(f"pinned Pi binary not found: {PI}")

    columns, rows = size
    master, slave = pty.openpty()
    set_winsize(master, rows, columns)
    assert FAKE_PORT is not None
    env = pi_test_environment(agent_dir.parent.parent, agent_dir, FAKE_PORT)
    env.update({
        "PI_TUI_WRITE_LOG": str(log_path),
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
    })
    cmd = [
        PI,
        "-e",
        str(ROOT),
        "--approve",
        "--no-session",
        *([] if enable_tools else ["--no-tools"]),
        "--provider",
        provider,
        "--model",
        model,
    ]
    parent_fd: int | None = None
    proc: subprocess.Popen[bytes] | None = None
    try:
        parent_sock, child_sock = socket.socketpair()
        try:
            os.set_inheritable(parent_sock.fileno(), False)
            os.set_inheritable(child_sock.fileno(), True)
            parent_fd = os.dup(parent_sock.fileno())
            child_fd = os.dup(child_sock.fileno())
        finally:
            parent_sock.close()
            child_sock.close()
        try:
            proc = subprocess.Popen(
                [sys.executable, "-B", "-c", PI_WRAPPER, json.dumps(cmd), str(child_fd)],
                stdin=slave,
                stdout=slave,
                stderr=slave,
                cwd=str(cwd),
                env=env,
                start_new_session=True,
                pass_fds=(child_fd,),
            )
        finally:
            with suppress(OSError):
                os.close(child_fd)
    except BaseException:
        with suppress(OSError):
            os.close(slave)
        with suppress(OSError):
            os.close(master)
        if parent_fd is not None:
            with suppress(OSError):
                os.close(parent_fd)
        raise
    with suppress(OSError):
        os.close(slave)

    owner: ProcessGroupOwner | None = None
    try:
        ready = _wait_supervisor_ready(proc, parent_fd, CONTROL_READY_TIMEOUT)
        pgid = os.getpgid(proc.pid)
        if pgid != proc.pid or proc.poll() is not None:
            raise RuntimeError(f"supervisor not group leader or exited (pgid={pgid}, rc={proc.returncode})")
        owner = ProcessGroupOwner(pgid=pgid, sentinel=proc, control_fd=parent_fd)
        remaining = ready.get("_remaining")
        if isinstance(remaining, (bytes, bytearray)) and remaining:
            owner.control_buffer = bytearray(remaining)
    except BaseException:
        with suppress(OSError):
            os.close(parent_fd)
        with suppress(Exception):
            if proc.poll() is None:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                except Exception:
                    with suppress(Exception):
                        proc.kill()
        with suppress(Exception):
            proc.wait(timeout=2)
        raise
    return proc, master, owner


def reader(master: int, stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            data = os.read(master, 4096)
            if not data:
                break
        except OSError:
            break


def send(master: int, text: str) -> None:
    os.write(master, text.encode())


def wait_stable(path: Path, timeout: float = 8.0, stable_for: float = 0.6) -> None:
    last_size = -1
    last_change = time.time()
    start = time.time()
    while time.time() - start < timeout:
        size = path.stat().st_size if path.exists() else 0
        if size != last_size:
            last_size = size
            last_change = time.time()
        elif time.time() - last_change >= stable_for:
            return
        time.sleep(0.1)
    raise TimeoutError(f"log not stable: {path}")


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
) -> Path:
    OUT.mkdir(parents=True, exist_ok=True)
    log_path = OUT / f"{name}.ansi.log"
    png_path = OUT / f"{name}.png"
    txt_path = OUT / f"{name}.txt"
    if log_path.exists():
        log_path.unlink()

    tmp_path = Path(tempfile.mkdtemp(prefix="ui-smoke-"))
    workspace = tmp_path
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
        config_path = workspace / ".pi" / "bifrost.json" if name == "init-refresh" else workspace / "bifrost.json"
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(json.dumps(config, indent=2) + "\n")
    home = workspace / "isolated-home"
    agent_dir = home / ".pi" / "agent"
    assert FAKE_PORT is not None
    native_retry = name in ("native-failover-success", "native-failover-exhausted", "native-failover-cancelled")
    native_cancel = name == "native-failover-cancelled"
    write_agent_fixture(agent_dir, FAKE_PORT, model_inventory, only_models, name in ("allowance-recovery", "native-failover-success", "native-failover-cancelled"))
    if native_retry:
        (agent_dir / "settings.json").write_text(json.dumps({
            "retry": {"enabled": True, "maxRetries": 1, "baseDelayMs": 1,
                      "provider": {"maxRetries": 0, "maxRetryDelayMs": 1000}},
        }) + "\n")
    if name in ("fresh-physical", "fresh-auto"):
        assert_fake_only_inventory(home, workspace, agent_dir, FAKE_PORT)

    before = fake_stats(FAKE_PORT)
    previous_attempts = before.get("attempts", {})
    attempts_before = previous_attempts if isinstance(previous_attempts, dict) else {}
    provider, model = ("bifrost", "auto") if launch_auto or native_retry or name in ("allowance-recovery", "auto-large-pool") else ("fake", "healthy")
    if name == "probe-consent-narrow":
        provider, model = "fake", "config-consent"
    proc: subprocess.Popen[bytes] | None = None
    master: int | None = None
    owner: ProcessGroupOwner | None = None
    stop = threading.Event()
    body_error: BaseException | None = None
    try:
        proc, master, owner = spawn_pi(
            log_path, workspace, agent_dir, provider, model, enable_tools=enable_tools, size=size
        )
        t = threading.Thread(target=reader, args=(master, stop), daemon=True)
        t.start()
        time.sleep(2.5)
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
            set_generation_gate(FAKE_PORT, "hold", "healthy")
        for delay, payload in actions:
            time.sleep(delay)
            send(master, payload)
            time.sleep(1.5)

        if name == "classify":
            wait_for_model_attempts(
                FAKE_PORT,
                {key: int(value) for key, value in attempts_before.items() if isinstance(value, int)},
                ("classifier", "healthy"),
            )
        if name == "classifier-degradation":
            wait_for_model_attempts(
                FAKE_PORT,
                {key: int(value) for key, value in attempts_before.items() if isinstance(value, int)},
                ("classifier", "healthy"),
            )
        if name == "classifier-runtime-invalid":
            wait_for_model_attempts(FAKE_PORT, attempts_before, ("healthy",))
            attempts_after = fake_stats(FAKE_PORT).get("attempts", {})
            if not isinstance(attempts_after, dict):
                raise AssertionError("fake provider returned malformed attempt counts")
            if int(attempts_after.get("classifier", 0)) != int(attempts_before.get("classifier", 0)):
                raise AssertionError("invalid runtime state still dispatched a classifier request")
            state_path = workspace / ".pi" / "bifrost-state.json"
            if state_path.read_text() != runtime_state_override:
                raise AssertionError("classifier commands rewrote invalid runtime-state bytes")
        if name == "allowance-recovery":
            wait_for_model_attempts(
                FAKE_PORT,
                {key: int(value) for key, value in attempts_before.items() if isinstance(value, int)},
                ("usage-exhausted",),
            )
            wait_for_provider_request(FAKE_PORT, "fake-backup", "healthy")
        if native_retry:
            expected = ["fail"] if name == "native-failover-exhausted" else ["fail", "healthy"]
            wait_for_model_attempts(FAKE_PORT, attempts_before, expected)
            if native_cancel:
                # Cancel only after the alternate has reached the held provider.
                send(master, "\x1b")
                wait_for_closed_alternate(FAKE_PORT, len(before["stats"]))
                wait_stable(log_path)
            elif name == "native-failover-success":
                wait_stable(log_path)
        if name == "auto-large-pool":
            wait_for_model_attempts(FAKE_PORT, attempts_before, ("pool-000",))
            stats = fake_stats(FAKE_PORT)
            attempts = stats.get("attempts", {})
            if not isinstance(attempts, dict) or int(attempts.get("pool-000", 0)) <= int(attempts_before.get("pool-000", 0)):
                raise AssertionError("large-pool Auto routing did not generate with the first configured model")
            if any(int(attempts.get(f"pool-{index:03d}", 0)) > int(attempts_before.get(f"pool-{index:03d}", 0)) for index in range(1, 513)):
                raise AssertionError("large-pool Auto routing generated with a model other than the configured first model")
        if name == "reload-invalid-economics":
            wait_for_model_attempts(FAKE_PORT, attempts_before, ("healthy",))
        if name in ("fresh-physical", "fresh-auto"):
            wait_for_model_attempts(FAKE_PORT, attempts_before, ("healthy",))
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

        time.sleep(2.0)
        raw = log_path.read_text(errors="ignore") if log_path.exists() else ""
        screen = Screen(*size)
        screen.parse(raw)
        if native_retry:
            generation_models = [f'{entry["provider"]}/{entry["model"]}' for entry in fake_stats(FAKE_PORT)["stats"][len(before["stats"]):]
                                 if entry["kind"] == "generation"]
            expected_routes = ["fake/fail"] if name == "native-failover-exhausted" else ["fake/fail", "fake-backup/healthy"]
            if generation_models != expected_routes:
                raise AssertionError(f"native retry generation sequence: {generation_models}, expected {expected_routes}")
            text = " ".join(re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", raw).split())
            notice = ("Pi retry selected fake-backup/healthy after fake/fail failed"
                      if name != "native-failover-exhausted" else "No other eligible model for this turn. No alternate was sent for this retry. Review /bifrost reliability")
            if notice not in text:
                raise AssertionError(f"native retry notice missing: {notice}")

        if native_cancel:
            visible = " ".join(" ".join(screen.lines()).split())
            if not re.search(r"abort|cancel", visible, re.IGNORECASE):
                raise AssertionError(f"cancelled native recovery did not show a stop: {visible}")
            if "No further automatic retry was sent" in text:
                raise AssertionError("cancelled alternate reported a contradictory stop or a reply")

        if name == "native-failover-success":
            visible = " ".join(" ".join(screen.lines()).split())
            for required in ("Pi retry selected fake-backup/healthy after fake/fail failed.", "(bifrost) auto", "→ healthy", "native recovery completed"):
                if required not in visible:
                    raise AssertionError(f"narrow native recovery lost {required!r}: {visible}")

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
        if native_cancel:
            # Keep the cancellation screenshot, then prove the editor accepts a
            # fresh turn and the cancelled alternate did not become an anchor.
            set_generation_gate(FAKE_PORT, "release", "healthy")
            next_before = fake_stats(FAKE_PORT)
            send(master, "native retry after cancellation\r")
            wait_for_model_attempts(FAKE_PORT, next_before["attempts"], ("fail", "healthy"))
            wait_stable(log_path)
            next_routes = [f'{entry["provider"]}/{entry["model"]}'
                           for entry in fake_stats(FAKE_PORT)["stats"][len(next_before["stats"]):]
                           if entry["kind"] == "generation"]
            if next_routes != ["fake/fail", "fake-backup/healthy"]:
                raise AssertionError(f"cancelled alternate changed next-turn affinity: {next_routes}")
            assert_no_network_violations(home)
        return png_path
    except BaseException as exc:
        body_error = exc
        raise
    finally:
        try:
            if native_cancel:
                set_generation_gate(FAKE_PORT, "release", "healthy")
        except Exception as release_error:
            if body_error is None:
                body_error = release_error
            else:
                print(f"generation gate cleanup failed: {release_error}", file=sys.stderr)
        finally:
            cleanup_capture(
                owner=owner,
                master=master,
                stop=stop,
                tmp_path=tmp_path,
                name=name,
                body_error=body_error,
            )


def main() -> int:
    global FAKE_PORT
    provider, FAKE_PORT = start_fake_provider()
    try:
        version = subprocess.run([PI, "--version"], capture_output=True, text=True, timeout=5, check=True).stdout.strip()
        print(f"[ui-smoke] using pinned Pi {version}")
        if version != "1.4.0":
            raise AssertionError(f"expected pinned Pi 1.4.0, got {version}")
        captures = [
        ("startup", True, []),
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
             "reliability": {"failover": True, "failureThreshold": 3, "retryOnAllowanceExhausted": False}},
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
        ("classifier-picker", True, [(0.5, "/bifrost classifier\r")], {"classifier": {"enabled": False, "backend": "prompt"}}),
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
            "classifier-runtime-invalid",
            True,
            [(0.5, "/bifrost classifier on\r"), (0.5, "/bifrost classifier status\r"), (0.5, "hello\r")],
            {"classifier": {"enabled": True, "backend": "typesafe", "fallback": "prompt", "model": "fake/classifier", "criteria": {"general": "Ordinary implementation work."}}},
            [], False, False, False, None, "{invalid json",
        ),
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
                "economics": {
                    "mode": "observe",
                    "scopes": {"example-provider": {"kind": "provider", "provider": "example"}},
                    "sources": [{"id": "manual-estimate", "scopeRef": "example-provider", "authority": "estimated"}],
                    "admission": [{"id": "monthly-reserve", "scopeRef": "example-provider", "windowId": "monthly", "reserveRatio": 0.15, "unknown": "ignore"}],
                    "observations": [],
                },
            },
        ),
        ("preview", True, [(0.5, "/bifrost classifier off\r"), (0.5, "/bifrost preview hello\r")]),
        ("preview-trace", True, [(0.5, "/bifrost classifier off\r"), (0.5, "/bifrost preview --trace hello\r")]),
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
        results = []
        for capture_spec in captures:
            name, enabled, actions = capture_spec[:3]
            config_override = capture_spec[3] if len(capture_spec) > 3 else None
            model_inventory = capture_spec[4] if len(capture_spec) > 4 else []
            reload_invalid_economics = capture_spec[5] if len(capture_spec) > 5 else False
            fresh_install = capture_spec[6] if len(capture_spec) > 6 else False
            launch_auto = capture_spec[7] if len(capture_spec) > 7 else False
            only_models = capture_spec[8] if len(capture_spec) > 8 else None
            runtime_state_override = capture_spec[9] if len(capture_spec) > 9 else None
            enable_tools = capture_spec[10] if len(capture_spec) > 10 else False
            size = capture_spec[11] if len(capture_spec) > 11 else (WIDTH, HEIGHT)
            print(f"[ui-smoke] capturing {name}…")
            results.append(capture(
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
            ))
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
                if "→ /bifrost off" not in dashboard_text or "Choose classifier backend" not in dashboard_text:
                    raise AssertionError("dashboard picker did not render the root command list")
                if "(fake) healthy" not in dashboard_text or "Bifrost ·" not in dashboard_text:
                    raise AssertionError("dashboard footer is not Pi-owned with a separate Bifrost status")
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
            if name == "classifier-picker":
                picker_text = (OUT / "classifier-picker.txt").read_text(errors="ignore")
                if "Classifier backend" not in picker_text or "prompt — choose a Pi model" not in picker_text:
                    raise AssertionError("classifier picker did not render the backend choices")
                if "(fake) healthy" not in picker_text or "Bifrost ·" not in picker_text:
                    raise AssertionError("classifier picker footer is not Pi-owned with a separate Bifrost status")
            if name == "preview-trace":
                trace_text = (OUT / "preview-trace.txt").read_text(errors="ignore")
                if "route trace v1" not in trace_text:
                    raise AssertionError("preview trace UI did not render the versioned route trace")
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
                for required in ("Classification", "Setting source:", "Readiness:"):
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
                if "Reserve policy · observe" not in reserve_text or "Source: manual-estimate · scope: example-provider · authority: estimated" not in reserve_text:
                    raise AssertionError("inspect UI did not render sanitized reserve policy evidence")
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
        print("[ui-smoke] done")
        for p in results:
            print(p)
        return 0
    finally:
        stop_process(provider)


if __name__ == "__main__":
    raise SystemExit(main())
