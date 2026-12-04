#!/usr/bin/env python3
"""Real Pi TUI config apply, no provider generation or confirmation keys."""
import importlib.util
import json
import os
import pty
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("bifrost_ui_smoke", ROOT / "scripts/ui-smoke.py")
assert spec is not None and spec.loader is not None
ui = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = ui
sys.dont_write_bytecode = True
spec.loader.exec_module(ui)


def run():
    with tempfile.TemporaryDirectory(prefix="bifrost-config-tui-") as temp:
        home = Path(temp)
        work = home / "work"
        agent = home / ".pi/agent"
        agent.mkdir(parents=True)
        (work / ".pi").mkdir(parents=True)
        source = work / ".pi/bifrost.json"
        original = {"schemaVersion": 2, "enabled": False, "default": "general", "models": {"general": ["fake/healthy"]}, "classifier": {"enabled": False}}
        source.write_text(json.dumps(original))
        (agent / "models.json").write_text(json.dumps({"providers": {"fake": {"baseUrl": "http://127.0.0.1:1/v1", "api": "openai-completions", "apiKey": "fixture-only", "models": [{"id": "healthy", "contextWindow": 8192, "maxTokens": 128}]}}}))
        (agent / "settings.json").write_text(json.dumps({"retry": {"enabled": False}, "enabledModels": ["fake/*"]}))
        log = home / "tui.log"
        result = work / "approval-result.json"
        env = ui.pi_test_environment(home, agent, 1)
        env.update({"TERM": "xterm-256color", "PI_TUI_WRITE_LOG": str(log)})
        master, slave = pty.openpty()
        ui.set_winsize(master, 12, 48)
        child = subprocess.Popen([ui.PI, "--approve", "--no-session", "--no-tools", "--model", "fake/healthy", "-e", str(ROOT), "-e", str(ROOT / "tests/fixtures/config-approval-extension.ts")], cwd=work, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        stop = threading.Event()
        reader = threading.Thread(target=ui.reader, args=(master, stop), daemon=True)
        reader.start()

        def wait(predicate, label):
            text = ""
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                screen = ui.Screen(48, 12)
                screen.parse(log.read_text(errors="replace") if log.exists() else "")
                text = "\n".join(screen.lines())
                if predicate(text):
                    return screen
                if child.poll() is not None:
                    raise AssertionError(f"Pi exited: {child.returncode}\n{text}")
                time.sleep(0.05)
            raise AssertionError(f"Timeout: {label}\n{text}")

        def invoke(argument, label):
            command = f"/approval-case {argument}".rstrip()
            ui.send(master, command)
            wait(lambda text: command in text, "command")
            ui.send(master, "\r")
            wait(lambda _: result.exists(), "apply result")
            outcome = json.loads(result.read_text())
            status = outcome["result"]["status"]
            notice = "Config recovery" if label == "recovery" else "Config apply"
            screen = wait(lambda text: f"{notice}: {status}" in text, "result notice")
            evidence = os.environ.get("BIFROST_TUI_EVIDENCE")
            if evidence:
                Path(evidence).mkdir(parents=True, exist_ok=True)
                screen.draw(Path(evidence) / f"config-{label}.png")
            result.unlink()
            assert "Apply this Bifrost configuration?" not in "\n".join(screen.lines())
            return outcome

        try:
            wait(lambda text: "Bifrost" in text and "healthy" in text, "startup")
            applied = invoke("", "success")
            assert applied["result"]["status"] == "ok" and applied["result"]["applied"] is True
            assert applied["result"]["reloaded"] is True and applied["reloads"] == 1
            assert json.loads(source.read_text())["description"] == "requested change"
            source.write_text(json.dumps(original))
            stale = invoke("stale", "stale")
            assert stale["result"]["status"] == "stale" and stale["result"]["applied"] is False
            assert stale["reloads"] == 0 and json.loads(source.read_text())["description"] == "external edit"
            source.write_text(json.dumps(original))
            recovered = invoke("recovery", "recovery")
            assert recovered["result"]["status"] == "ok" and recovered["reloads"] == 1
            ui.assert_no_network_violations(home)
            print("PASS: pinned Pi TUI applies without confirmation and rejects stale proposal")
        finally:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
            stop.set()
            os.close(master)
            reader.join(timeout=2)


if __name__ == "__main__":
    run()
