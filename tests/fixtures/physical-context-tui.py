#!/usr/bin/env python3
"""Real Pi PTY: observed Escape revokes a held physical classifier."""
import contextlib
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path


def on_terminate(_signal, _frame):
    raise SystemExit("terminated")


signal.signal(signal.SIGTERM, on_terminate)
root = Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory(prefix="bifrost-physical-tui-") as temp:
    scratch = Path(temp)
    home, agent, work = scratch / "home", scratch / "agent", scratch / "work"
    for path in (home, agent, work):
        path.mkdir()
    scenario = sys.argv[1] if len(sys.argv) > 1 else "observed"
    config = {
        "schemaVersion": 2, "enabled": True, "default": "general",
        "models": {"general": ["faux/capable"], "quick": ["faux/other"]}, "affinity": {"mode": "off"},
        "classifier": {"enabled": True, "backend": "typesafe", "fallback": "regex",
                       "criteria": {"general": "ordinary task", "quick": "short task"}, "context": {"enabled": True}},
        "reliability": {"enabled": True}, "cache": {"enabled": True, "path": str(scratch / "cache")},
    }
    if scenario == "exact-model":
        config["rules"] = [{"pattern": "select exact model", "model": "faux/other"}]
    (agent / "bifrost.json").write_text(json.dumps(config))
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "TERM": "xterm-256color",
           "PI_CODING_AGENT_DIR": str(agent), "PI_OFFLINE": "1", "TYPESAFE_API_KEY": "fixture-only",
           "BIFROST_PHYSICAL_TUI_SCRATCH": str(scratch), "BIFROST_TEST_DENY_ALL": "1",
           "BIFROST_TEST_NETWORK_VIOLATIONS": str(scratch / "violations"),
           "NODE_OPTIONS": "--require=" + str(root / "scripts/test-outbound-guard.cjs"),
           "BIFROST_PHYSICAL_CASE": scenario,
           "BIFROST_PHYSICAL_EARLY": scenario if scenario in {"consume", "transform"} else ""}
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("Node not found")
    fd, slave = pty.openpty()
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 110, 0, 0))
    process = subprocess.Popen(
        [node, str(root / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
         "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
         "--no-themes", "--no-context-files", "--no-mcp", "--model", "faux/capable",
         "-e", str(root / "tests/fixtures/physical-context-tui.mjs")],
        cwd=work, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
    )
    os.close(slave)
    output = bytearray()
    def wait(predicate, label, seconds=15):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if predicate():
                return
            ready, _, _ = select.select([fd], [], [], .05)
            if ready:
                try:
                    output.extend(os.read(fd, 65536))
                except OSError:
                    break
        raise AssertionError(label + ": " + output[-5000:].decode(errors="replace"))
    def lines(name):
        path = scratch / name
        return path.read_text().splitlines() if path.exists() else []
    try:
        wait(lambda: (scratch / "ready").exists(), "Pi not ready")
        os.write(fd, b"warmup physical context\r")
        wait(lambda: len(lines("generation")) == 1, "warmup did not generate")
        time.sleep(.4)
        os.write(fd, b"second physical exchange\r")
        wait(lambda: len(lines("generation")) == 2, "second exchange did not generate")
        time.sleep(.4)
        os.write(fd, b"third physical exchange\r")
        wait(lambda: len(lines("generation")) == 3, "third exchange did not generate")
        assert not (scratch / "cache").exists(), "context-eligible physical turns wrote prompt cache"
        time.sleep(.4)
        if scenario == "exact-model":
            classifier_count = len(lines("classifier"))
            os.write(fd, b"select exact model\r")
            wait(lambda: len(lines("generation")) == 4, "exact-model rule did not generate")
            assert len(lines("classifier")) == classifier_count, "exact-model rule sent classifier request"
            assert lines("switch") == ["faux/other"], "exact-model rule must switch once to target model"
            print("PASS: exact-model rule switched and generated without classifier context")
            sys.exit(0)
        os.write(fd, b"hold physical classifier\r")
        wait(lambda: (scratch / "waiting").exists(), "classifier not held")
        state = json.loads(lines("states")[-1])
        assert state["prompt"] == "hold physical classifier"
        assert state["previous_exchanges"] == [
            {"user": "second physical exchange", "assistant": "fixture response"},
            {"user": "third physical exchange", "assistant": "fixture response"},
        ]
        if not env["BIFROST_PHYSICAL_EARLY"] and scenario != "empty":
            os.write(fd, b"x")
            wait(lambda: (scratch / "nonmatching").exists(), "nonmatching key not delivered")
            os.write(fd, b"\x1b[27;1:3u")
            wait(lambda: (scratch / "release-key").exists(), "release key not delivered")
            os.write(fd, b"\x1b[200~\x1b\x1b[201~")
            wait(lambda: (scratch / "paste").exists(), "paste not delivered")
            assert b"turn was not sent" not in output, "nonpress input cancelled preflight"
            os.write(fd, b"d")
            wait(lambda: b"Fixture focused dialog" in output, "dialog not focused")
        os.write(fd, b"\x1b")
        if env["BIFROST_PHYSICAL_EARLY"]:
            wait(lambda: len(lines("escape")) == 1, "earlier listener did not receive Escape")
            time.sleep(.1)
            (scratch / "release").write_text("release")
            wait(lambda: len(lines("generation")) == 4, "hidden Escape incorrectly cancelled")
            assert not lines("switch")
            print("PASS: earlier listener " + env["BIFROST_PHYSICAL_EARLY"] + " hides Escape from Bifrost")
            sys.exit(0)
        wait(lambda: b"turn was not sent" in output, "observed Escape not handled")
        if scenario != "empty":
            wait(lambda: (scratch / "dialog-closed").exists(), "Escape did not reach focused dialog")
        (scratch / "release").write_text("release")
        time.sleep(.4)
        assert len(lines("generation")) == 3, "late classifier dispatched generation"
        assert not lines("switch"), "contextual preflight called setModel"
        if scenario == "empty":
            os.write(fd, b"\r")
            wait(lambda: len(lines("generation")) == 4, "unchanged editor did not restore original prompt")
            assert lines("classifier")[-1] == "hold physical classifier", f"empty editor lost original prompt: {lines('classifier')}"
            print("PASS: Escape restores original prompt when editor stayed empty")
            sys.exit(0)
        os.write(fd, b"\x15hold physical admission\r")
        wait(lambda: (scratch / "waiting-admission").exists(), "outer admission not held")
        if scenario == "draft":
            os.write(fd, b"newer draft")
            time.sleep(.1)
        os.write(fd, b"\x1b")
        wait(lambda: len(lines("escape")) == 2, "admission Escape not observed")
        time.sleep(.1)
        (scratch / "release-admission").write_text("release")
        wait(lambda: b"routing became stale" in output or b"contextual routing became stale" in output, "admission cancellation not handled")
        assert len(lines("generation")) == 3, "late admission dispatched generation"
        assert not lines("switch"), "contextual admission called setModel"
        if scenario == "draft":
            os.write(fd, b"\r")
            wait(lambda: len(lines("generation")) == 4, "new editor draft was overwritten")
            assert lines("classifier")[-1] == "newer draft", f"Escape did not preserve newer editor text: {lines('classifier')}"
            print("PASS: Escape preserves newer editor draft")
            sys.exit(0)
        os.write(fd, b"\x15choose different model\r")
        wait(lambda: b"Use Pi model picker" in output, "different-model decision not handled")
        assert b"Prior conversation context" in output, "different-model notice omitted history disclosure"
        assert len(lines("generation")) == 3, "different-model decision dispatched generation"
        assert not lines("switch"), "different-model decision called setModel"
        assert not (scratch / "cache").exists(), "contextual decisions wrote prompt cache"
        assert not (scratch / "violations").exists() or not (scratch / "violations").read_text()
        print("PASS: real Pi TUI Escape handled held classifier and outer admission; no late generation or setModel")
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        os.close(fd)
