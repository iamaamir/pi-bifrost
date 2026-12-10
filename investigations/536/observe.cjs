const cp = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { performance } = require("node:perf_hooks");
const out = process.env.DIAG_536_LOG;
if (out) {
  const spawn = cp.spawn;
  const now = () => performance.timeOrigin + performance.now();
  const record = (event, data) => fs.appendFileSync(out, JSON.stringify({ t: now(), observer: process.pid, event, ...data }) + "\n");
  function snapshot(pid) {
    try {
      const rows = cp.execFileSync("ps", ["-eo", "pid=,ppid=,pgid=,stat=,comm="], { encoding: "utf8", timeout: 500 })
        .trim().split("\n").map(line => line.trim().split(/\s+/, 5));
      const ids = new Set([String(pid)]);
      for (let n = 0; n < rows.length; n++) {
        const size = ids.size;
        for (const row of rows) if (ids.has(row[1])) ids.add(row[0]);
        if (ids.size === size) break;
      }
      let fds = [], wchan = null;
      try { fds = fs.readdirSync("/proc/" + pid + "/fd").map(fd => { try { return [fd, fs.readlinkSync("/proc/" + pid + "/fd/" + fd)]; } catch { return [fd, null]; } }); } catch {}
      try { wchan = fs.readFileSync("/proc/" + pid + "/wchan", "utf8"); } catch {}
      return { owned: rows.filter(row => ids.has(row[0])), fds, wchan };
    } catch (error) { return { error: String(error) }; }
  }
  cp.spawn = function(command, args, options) {
    const child = spawn.apply(this, arguments);
    if (!Array.isArray(args)) return child;
    const rpc = args.includes("--mode") && args.includes("rpc");
    const nested = args.includes("--test") && args.some(arg => String(arg).includes("queued steering message"));
    if (!rpc && !nested) return child;
    const pid = child.pid;
    const log = (event, data = {}) => record(event, { pid, kind: rpc ? "rpc" : "nested-test", ...data });
    log("spawn");
    let stderr = "", stdout = "";
    child.stderr?.on("data", chunk => { if (stderr.length < 262144) stderr += String(chunk).slice(0, 262144 - stderr.length); });
    if (nested) child.stdout?.on("data", chunk => { if (stdout.length < 1048576) stdout += String(chunk).slice(0, 1048576 - stdout.length); });
    if (rpc && child.stdin) {
      const end = child.stdin.end;
      child.stdin.end = function() { log("stdin-eof", { exitCode: child.exitCode, signalCode: child.signalCode }); return end.apply(this, arguments); };
    }
    const kill = child.kill;
    child.kill = function(signal) {
      const before = now();
      const state = snapshot(pid);
      const result = kill.apply(this, arguments);
      log("kill", { before, signal, result, exitCode: child.exitCode, signalCode: child.signalCode, state });
      return result;
    };
    child.once("exit", (code, signal) => log("exit", { code, signal }));
    child.once("close", (code, signal) => {
      const path = options?.env?.BIFROST_TEST_NETWORK_VIOLATIONS;
      let network = null;
      if (path) { try { network = fs.readFileSync(path, "utf8").slice(0, 65536); } catch (error) { network = { error: error.code }; } }
      log("close", { code, signal, stderr, ...(nested ? { stdout } : {}), network });
    });
    return child;
  };
  syncBuiltinESMExports();
}
