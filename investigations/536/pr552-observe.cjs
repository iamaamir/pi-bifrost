const cp = require("node:child_process");
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");
const { syncBuiltinESMExports } = require("node:module");
const out = process.env.DIAG536_LOG;
if (out) {
  const now = () => performance.timeOrigin + performance.now();
  const record = (event, fields = {}) => {
    fs.appendFileSync(out, JSON.stringify({ time: now(), pid: process.pid, event, ...fields }) + "\n");
  };
  record("process-start", { parent: process.ppid, rpc: process.env.DIAG536_RPC === "1" });
  if (process.env.DIAG536_RPC === "1") {
    const tasks = {};
    const resources = () => ({
      tasks: { ...tasks },
      active: process.getActiveResourcesInfo(),
      handles: process._getActiveHandles().map(h => h.constructor?.name ?? "unknown"),
      requests: process._getActiveRequests().map(h => h.constructor?.name ?? "unknown"),
    });
    let sampling = false;
    function startSampling() {
      if (sampling) return;
      sampling = true;
      for (const ms of [250, 1000, 1750]) {
        setTimeout(() => record("resource-sample", { nominalMs: ms, ...resources() }), ms).unref();
      }
    }
    globalThis.__diag536Task = (name, delta) => {
      tasks[name] = (tasks[name] ?? 0) + delta;
      record("task", { name, delta, ...resources() });
    };
    globalThis.__diag536Stage = (name, fields = {}) => {
      record("stage", { name, ...fields, ...resources() });
      if (name === "bifrost-shutdown-start") startSampling();
    };
    record("rpc-start");
    const input = process.stdin;
    const emit = input.emit;
    input.emit = function(event) {
      if (event === "end" || event === "close") {
        record("stdin-" + event, resources());
        startSampling();
      }
      return emit.apply(this, arguments);
    };
    const exit = process.exit;
    process.exit = function(code) {
      record("exit-request", { code: code ?? process.exitCode, ...resources() });
      return exit.apply(this, arguments);
    };
    process.once("beforeExit", code => record("before-exit", { code, ...resources() }));
    process.once("exit", code => record("exit-event", { code, ...resources() }));
  } else {
    const spawn = cp.spawn;
    let phase = 0;
    cp.spawn = function(command, args, options) {
      if (Array.isArray(args) && args.includes("--test") && args.some(arg => arg.startsWith("--test-name-pattern=does not replay an allowance failure after a synthetic tool side effect"))) {
        const child = spawn.apply(this, arguments);
        record("g03-phase-spawn", { child: child.pid, phase: ++phase });
        return child;
      }
      if (!Array.isArray(args) || !args.includes("--mode") || !args.includes("rpc")) return spawn.apply(this, arguments);
      const env = { ...(options?.env ?? process.env), DIAG536_LOG: out, DIAG536_RPC: "1" };
      const requireArg = "--require=" + __filename;
      if (!(env.NODE_OPTIONS ?? "").includes(requireArg)) env.NODE_OPTIONS = ((env.NODE_OPTIONS ?? "") + " " + requireArg).trim();
      // No V8 flags, added waits, or changed shutdown behavior.
      const child = spawn.call(this, command, args, { ...options, env });
      const log = (event, fields = {}) => record(event, { child: child.pid, ...fields });
      log("spawn");
      let tick = now();
      const timer = setInterval(() => { const t = now(); if (t - tick > 150) log("parent-loop-gap", { elapsedMs: t - tick }); tick = t; }, 50);
      timer.unref();
      let deadlineTimer;
      child.once("close", () => { clearInterval(timer); clearTimeout(deadlineTimer); });
      const end = child.stdin.end;
      child.stdin.end = function() {
        log("parent-eof");
        deadlineTimer ??= setTimeout(() => log("original-deadline", {
          exitCode: child.exitCode, signalCode: child.signalCode,
        }), 2_000);
        deadlineTimer.unref();
        return end.apply(this, arguments);
      };
      const kill = child.kill;
      child.kill = function(signal) {
        const requested = now();
        const result = kill.apply(this, arguments);
        log("kill", { requested, signal, result, exitCode: child.exitCode, signalCode: child.signalCode });
        return result;
      };
      let stderr = "";
      child.stderr.on("data", chunk => { if (stderr.length < 262144) stderr += String(chunk).slice(0, 262144 - stderr.length); });
      child.once("exit", (code, signal) => log("child-exit", { code, signal }));
      child.once("close", (code, signal) => {
        let network = null;
        try { network = fs.readFileSync(env.BIFROST_TEST_NETWORK_VIOLATIONS, "utf8").slice(0, 65536); }
        catch (error) { network = { error: error.code }; }
        log("child-close", { code, signal, stderr, network });
      });
      return child;
    };
    syncBuiltinESMExports();
  }
}
