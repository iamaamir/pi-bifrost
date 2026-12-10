// Diagnostic preload. OS process sampling runs in a separate Python process.
const cp = require("node:child_process");
const fs = require("node:fs");
const { performance, monitorEventLoopDelay } = require("node:perf_hooks");
const { syncBuiltinESMExports } = require("node:module");
const dir = process.env.DIAG536_DIR;
if (dir) {
  const originalSpawn = cp.spawn;
  const now = () => performance.timeOrigin + performance.now();
  const record = (event, fields = {}) => fs.appendFileSync(
    `${dir}/parent-${process.pid}.jsonl`,
    JSON.stringify({ time: now(), observer: process.pid, event, ...fields }) + "\n",
  );
  cp.spawn = function(command, args) {
    const child = originalSpawn.apply(this, arguments);
    if (!Array.isArray(args) || !args.includes("--mode") || !args.includes("rpc")) return child;
    const pid = child.pid;
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    let lastTick = performance.now(), maxTickGapMs = 0;
    const timer = setInterval(() => {
      const current = performance.now();
      maxTickGapMs = Math.max(maxTickGapMs, current - lastTick);
      lastTick = current;
    }, 20);
    timer.unref();
    const sampler = originalSpawn(
      "python3",
      [process.env.DIAG536_SAMPLER, String(pid), `${dir}/os-${pid}.jsonl`],
      { stdio: "ignore" },
    );
    const log = (event, fields = {}) => record(event, { child: pid, ...fields });
    log("spawn", { sampler: sampler.pid });
    const end = child.stdin.end;
    child.stdin.end = function() { log("eof"); return end.apply(this, arguments); };
    const kill = child.kill;
    child.kill = function(signal) {
      const result = kill.apply(this, arguments);
      log("kill", { signal, result, exitCode: child.exitCode, signalCode: child.signalCode });
      return result;
    };
    child.once("exit", (code, signal) => log("exit", { code, signal }));
    child.once("close", (code, signal) => {
      maxTickGapMs = Math.max(maxTickGapMs, performance.now() - lastTick);
      log("close", { code, signal, eventLoopMaxMs: delay.max / 1e6, maxTickGapMs });
      clearInterval(timer);
      delay.disable();
    });
    return child;
  };
  syncBuiltinESMExports();
}
