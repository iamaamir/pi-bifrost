// Adapted from Node.js PR #66171 test/parallel/test-process-exit-background-gc.js
// (Node.js MIT license). Keep the allocation and calibrated threadpool workload.
const { pbkdf2, pbkdf2Sync } = require("node:crypto");
const keep = Array.from({length: 100000}, (_, i) => ({i}));
const start = process.hrtime.bigint();
pbkdf2Sync("a", "b", 200000, 64, "sha512");
const ns = Number(process.hrtime.bigint() - start) / 200000;
const iterations = Math.ceil(1e9 / ns);
setTimeout(() => {
  pbkdf2("a", "b", iterations, 64, "sha512", () => {});
  for (let i=0; i<40; i++) new Array(100000).fill(i);
  process.stderr.write("exit requested\n");
  if (process.argv[2] === "natural") process.exitCode = 0;
  else process.exit(0);
}, 300);
