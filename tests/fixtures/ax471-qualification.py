"""Disposable witness for AX471-01/02/03. Never signal sampled PIDs."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(sys.argv[1]).resolve()
EXPECTED = "bd9b07b6cc4ce4c7295eda4732cff326570a3d81"
SOURCE = ROOT / "scripts/ui-smoke.py"
assert subprocess.check_output(["git", "hash-object", str(SOURCE)], text=True).strip() == EXPECTED
scratch = Path(tempfile.mkdtemp(prefix="ax471-qualification-")).resolve()
stage = scratch / "source"
stage.mkdir()
for path in subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0"):
    if not path:
        continue
    dest = stage / path
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / path, dest)
(stage / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
source = stage / "scripts/ui-smoke.py"
pristine = source.read_bytes()
assert pristine == SOURCE.read_bytes()
receipt = {"candidateBlob": EXPECTED, "signal": [], "lateReader": [], "faults": [], "errors": []}


def save():
    artifact = os.environ.get("BIFROST_ACCEPTANCE_ARTIFACT_DIR")
    if artifact:
        (Path(artifact) / "ax471-qualification.json").write_text(json.dumps(receipt, indent=2))


def control(label, action):
    try:
        action()
    except Exception as error:
        receipt["errors"].append({"phase": label, "error": str(error)})
        print(f"{label}: {type(error).__name__}: {error}", file=sys.stderr)
    finally:
        source.write_bytes(pristine)
        save()


def proc_snapshot():
    rows = {}
    for item in Path("/proc").iterdir():
        if not item.name.isdigit():
            continue
        try:
            fields = (item / "stat").read_text().rsplit(")", 1)[1].split()
            cmd = (item / "cmdline").read_bytes().split(b"\0")
            rows[int(item.name)] = (int(fields[1]), fields[19], fields[0], cmd)
        except (OSError, ValueError, IndexError):
            continue
    return rows


def descendants(pid, rows):
    found = {pid}
    while True:
        more = {p for p, (parent, *_rest) in rows.items() if parent in found}
        if more <= found:
            return found - {pid}
        found |= more


def run_entry(signum, label, mutant=False):
    owned = scratch / label
    owned.mkdir()
    temp = owned / "tmp"
    temp.mkdir()
    out = stage / "screenshots/ui-smoke"
    shutil.rmtree(out, ignore_errors=True)
    log = owned / "runner.log"
    seen = {}
    peak = {"providers": 0, "anchors": 0, "pi": 0, "fds": 0, "threads": 0}
    sent = False
    later = False
    before = []
    signal_at = None
    with log.open("wb") as output:
        proc = subprocess.Popen([sys.executable, str(stage / "scripts/ui-tests/01-smoke.test.py")],
                                cwd=stage, stdout=output, stderr=subprocess.STDOUT,
                                env={**os.environ, "TMPDIR": str(temp), "PYTHONUNBUFFERED": "1"})
        start = time.monotonic()
        try:
            while time.monotonic() - start < 65 and proc.poll() is None:
                rows = proc_snapshot()
                children = descendants(proc.pid, rows)
                live = {p for p in children if rows[p][2] != "Z"}
                for p in live:
                    seen[p] = rows[p][1]
                providers = {p for p in live if any(a.endswith(b"/fake-provider-server.mjs") for a in rows[p][3])}
                anchors = {p for p in live if len(rows[p][3]) > 2 and rows[p][3][1] == b"-c" and b"def sweep(" in rows[p][3][2]}
                pi = {p for p in live if rows[p][0] in anchors}
                for name, value in [("providers",len(providers)),("anchors",len(anchors)),("pi",len(pi))]:
                    peak[name] = max(peak[name], value)
                try:
                    peak["fds"] = max(peak["fds"], len(list(Path(f"/proc/{proc.pid}/fd").iterdir())))
                    peak["threads"] = max(peak["threads"], len(list(Path(f"/proc/{proc.pid}/task").iterdir())))
                except FileNotFoundError:
                    pass
                text = log.read_text(errors="replace")
                names = re.findall(r"\[ui-smoke\] capturing ([^\s…]+)", text)
                if not sent and len(providers) == len(anchors) == len(pi) == 2 and "[ui-smoke] captured startup in " not in text:
                    before = names[:]
                    assert set(before) == {"startup", "dimout-observe"}, before
                    proc.send_signal(signum)
                    sent = True
                    signal_at = time.monotonic()
                # A bypass must remain observable, not wait for unrelated
                # later UI scenarios or cancellation during provider startup.
                if mutant and sent and ("[ui-smoke] captured startup in " in text):
                    later = True
                    proc.send_signal(signal.SIGINT)
                    break
                if sent and len(names) > 2:
                    later = True
                    # The TERM-only fault still honors SIGINT. Stop by owned Popen.
                    proc.send_signal(signal.SIGINT)
                    break
                time.sleep(0.025)
            if proc.poll() is None:
                proc.wait(timeout=15 if sent else 1)
        finally:
            if proc.poll() is None:
                proc.send_signal(signal.SIGINT)
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
    text = log.read_text(errors="replace")
    names = re.findall(r"\[ui-smoke\] capturing ([^\s…]+)", text)
    deadline = time.monotonic() + 5
    while True:
        rows = proc_snapshot()
        survivors = [p for p, identity in seen.items() if p in rows and rows[p][1] == identity and rows[p][2] != "Z"]
        if not survivors or time.monotonic() >= deadline:
            break
        time.sleep(.05)
    evidence = {"signal": signum.name, "phase": label, "admitted": names, "sampledOwned": len(seen),
                "peak": peak, "exit": proc.returncode, "remainingSampled": len(survivors),
                "scratchRemaining": len(list(temp.glob("ui-smoke-*"))),
                "cooperativeDiagnostic": "ui-smoke cancelled" in text,
                "startupCompleted": "[ui-smoke] captured startup in " in text,
                "sent": sent, "settlementSeconds": None if signal_at is None else round(time.monotonic()-signal_at, 3)}
    print(json.dumps(evidence), flush=True)
    assert sent, "actual two-capture entrypoint signal was not delivered"
    assert not survivors, f"sampled owned descendants survived: {survivors}"
    # Identical behavioral assertion for intact and deliberately broken source.
    # Mutant-specific teardown is not evidence that the intact candidate fails.
    def no_success_after_signal():
        assert not evidence["startupCompleted"] and len(names) == 2, "no capture success or later batch admission after early signal"
    if mutant:
        try:
            no_success_after_signal()
        except AssertionError as error:
            receipt["faults"].append({"fault": "TERM bypass", "namedAssertion": str(error), "outcome": "RED", **evidence})
        else:
            raise AssertionError("TERM bypass did not demonstrate a cancellation violation")
    else:
        no_success_after_signal()
        assert proc.returncode != 0, "cancelled entrypoint reported success"
        assert evidence["scratchRemaining"] == 0, "owned capture scratch remained"
        assert "[ui-smoke] done" not in text, "cancelled entrypoint printed success"
        assert evidence["cooperativeDiagnostic"], "missing cooperative cancellation diagnostic"
        assert peak["providers"] <= 2 and peak["anchors"] <= 2 and peak["pi"] <= 2, peak
        receipt["signal"].append(evidence)


def load_ui():
    spec = importlib.util.spec_from_file_location("ax471_ui", source)
    ui = importlib.util.module_from_spec(spec)
    sys.modules["ax471_ui"] = ui
    spec.loader.exec_module(ui)
    return ui


def late_reader(label, release_on_cleanup, mutant=False):
    ui = load_ui()
    ui.OUT = scratch / label
    original_spawn = ui.spawn_pi
    original_cleanup = ui.cleanup_capture
    capture_record = []
    release = threading.Event()
    entered = threading.Event()
    reader_threads = []
    def reader(master, stop):
        reader_threads.append(threading.current_thread())
        entered.set()
        release.wait(20)
    def spawn(*args, **kwargs):
        cap = original_spawn(*args, **kwargs)
        capture_record.append((cap, args[1], os.fstat(cap.master)))
        return cap
    def cleanup(*args, **kwargs):
        result = original_cleanup(*args, **kwargs)
        cap = capture_record[0][0]
        assert os.fstat(cap.master).st_ino == capture_record[0][2].st_ino, "master closed before reader retired"
        if release_on_cleanup:
            release.set()
        return result
    def fault(*args, **kwargs):
        assert entered.wait(5)
        raise RuntimeError("injected capture primary")
    ui.reader = reader
    ui.spawn_pi = spawn
    ui.cleanup_capture = cleanup
    ui.wait_for_output = fault
    try:
        try:
            ui.capture("startup", True)
        except RuntimeError as error:
            assert str(error) == "injected capture primary", str(error)
        else:
            raise AssertionError("capture failure lost")
        cap, workspace, identity = capture_record[0]
        assert workspace.is_dir(), "failed initial retirement must preserve fixture"
        assert cap.anchor.poll() is not None, "anchor not reaped"
        try:
            stat = os.fstat(cap.master)
            same = (stat.st_dev, stat.st_ino) == (identity.st_dev, identity.st_ino)
        except OSError:
            same = False
        if release_on_cleanup:
            assert not reader_threads[0].is_alive()
            def closed_after_retirement():
                assert not same, "late retired master closed"
            if mutant:
                try:
                    closed_after_retirement()
                except AssertionError as error:
                    receipt["faults"].append({"fault":"late close bypass","namedAssertion":str(error),"outcome":"RED"})
                else:
                    raise AssertionError("late-close bypass was not detected")
            else:
                closed_after_retirement()
        else:
            assert reader_threads[0].is_alive() and same, "live reader must retain its master"
        receipt["lateReader"].append({"phase": label, "stillOwned": same, "readerAlive": reader_threads[0].is_alive(), "fixtureRetained": True})
    finally:
        release.set()
        for thread in reader_threads:
            thread.join(5)
        for cap, workspace, identity in capture_record:
            try:
                st = os.fstat(cap.master)
                if (st.st_dev, st.st_ino) == (identity.st_dev, identity.st_ino):
                    os.close(cap.master)
            except OSError:
                pass
            shutil.rmtree(workspace, ignore_errors=True)


def replace_once(old, new):
    assert pristine.count(old) == 1
    source.write_bytes(pristine.replace(old, new))


def signal_fault():
    replace_once(b"signal.signal(sig, cancel.request_stop) for sig",
                 b"signal.signal(sig, (lambda *_: None) if sig == signal.SIGTERM else cancel.request_stop) for sig")
    run_entry(signal.SIGTERM, "term-bypass", mutant=True)


def reader_fault():
    replace_once(b"if retire_reader(reader_thread, stop):\n                        os.close(capture.master)",
                 b"if retire_reader(reader_thread, stop):\n                        pass")
    late_reader("late-close-bypass", True, mutant=True)


ok = False
try:
    control("term", lambda: run_entry(signal.SIGTERM, "term"))
    control("term-bypass", signal_fault)
    control("term-restored", lambda: run_entry(signal.SIGTERM, "term-restored"))
    control("fresh-int", lambda: run_entry(signal.SIGINT, "fresh-int"))
    control("late-retired", lambda: late_reader("late-retired", True))
    control("still-live", lambda: late_reader("still-live", False))
    control("late-close-bypass", reader_fault)
    control("late-restored", lambda: late_reader("late-restored", True))
    assert source.read_bytes() == pristine
    receipt["restoredSha256"] = hashlib.sha256(pristine).hexdigest()
    save()
    print(json.dumps(receipt), flush=True)
    assert not receipt["errors"], json.dumps(receipt["errors"])
    ok = True
finally:
    if ok:
        shutil.rmtree(scratch)
    else:
        print(f"Qualification scratch retained: {scratch}", file=sys.stderr)
