import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCompiled, compileRules } from "../rules.ts";
import { verifyRulePatterns } from "../safety.ts";

const UNIQUE = `${process.pid}-${Date.now()}`;

/** Use distinct literal patterns so the expected verdict sequence is unambiguous. */
function freshPattern(name: string): string {
  return `probe-${name}-${UNIQUE}-literal`;
}

function withEnv(overrides: Record<string, string | undefined>, run: () => void): void {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) previous.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * A stub probe whose first and later invocations emit fixed verdict streams.
 * Verdicts are passed as arrays so no escape sequence is written or interpreted.
 */
function sequenceProbe(directory: string, first: string[], later: string[]): { probe: string; calls: () => number } {
  const counter = join(directory, "calls");
  const probe = join(directory, "sequence-node");
  const payload = (lines: string[]): string => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);
  const script = `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
// Consume the request before emitting verdicts, as the real verifier does.
readFileSync(0, "utf8");
const counter = ${JSON.stringify(counter)};
let calls = 0;
try { calls = Number(readFileSync(counter, "utf8")); } catch {}
calls += 1;
writeFileSync(counter, String(calls));
process.stdout.write(calls === 1 ? ${JSON.stringify(payload(first))} : ${JSON.stringify(payload(later))});
`;
  writeFileSync(probe, script, { mode: 0o755 });
  // Warm the new script and the interpreter before the measured call: a cold
  // exec can approach the production probe timeout under Stryker's parallel
  // load. The counter is reset so the measured sequence still starts at call 1.
  spawnSync(probe, [], { input: "", encoding: "utf8" });
  rmSync(counter, { force: true });
  return { probe, calls: () => Number(existsSync(counter) ? readFileSync(counter, "utf8") : 0) };
}

/** Run a case in a bounded child so a mutant cannot hang the test runner. */
function runIsolated(source: string, moduleUrl: string) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", source, moduleUrl],
    { encoding: "utf8", timeout: 2500, killSignal: "SIGKILL" },
  );
}

describe("rule safety verification", () => {
    it("drops rule patterns whose backtracking explodes on a small canary", () => {
      // Security regression: a repo-provided rule with nested quantifiers
      // hangs the host event loop synchronously before the message is sent.
      // compileRules must drop the rule (fail closed to later rules/default)
      // instead of shipping a pattern that cannot run within a bounded budget.
      const compiled = compileRules([
        { pattern: "^(a+)+$", model: "quick" },
        { pattern: "hello", model: "general" },
      ]);
      assert.deepEqual(compiled.map((rule) => rule.model), ["general"]);
    });

    it("rejects a missing explicit verifier without falling back", () => {
      withEnv({ BIFROST_PROBE_NODE: join(tmpdir(), "bifrost-no-such-node-binary") }, () => {
        assert.deepEqual(compileRules([{ pattern: "fallback-probe-pattern", model: "general" }]), []);
      });
      withEnv({ BIFROST_PROBE_NODE: undefined }, () => {
        assert.equal(compileRules([{ pattern: "fallback-probe-pattern", model: "general" }]).length, 1,
          "a transient launch failure must not survive into the next policy");
      });
    });

    it("attempts only the selected missing executable and never falls back", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-no-fallback-"));
      try {
        const missing = join(directory, "missing-node");
        const script = `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const original = childProcess.spawnSync;
const calls = [];
childProcess.spawnSync = (...args) => { calls.push(args[0]); return original(...args); };
syncBuiltinESMExports();
process.env.BIFROST_PROBE_NODE = ${JSON.stringify(missing)};
const { verifyRulePatterns } = await import(process.argv[1]);
process.stdout.write(JSON.stringify({ calls, accepted: [...verifyRulePatterns(["safe literal"])] }));`;
        const result = runIsolated(script, new URL("../safety.ts", import.meta.url).href);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { calls: [missing], accepted: [] });
        assert.match(result.stderr, /1 rule\(s\) skipped: Rule verifier could not start/);
        assert.match(result.stderr, /BIFROST_PROBE_NODE/);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it("does not let PATH choose the probe binary on a Node host", () => {
      // The probe is a security control: its verdict decides whether a rule can
      // run. Resolving `node` through PATH let anyone who controls the
      // environment substitute a binary that answers "safe" for every pattern.
      // Under Node the hosting binary is the production engine and is used
      // directly; under Bun there is no Node binary to reuse, so the lookup
      // stays and this test does not apply.
      if ((process.versions as Record<string, string | undefined>).bun) return;
      const dir = mkdtempSync(join(tmpdir(), "bifrost-probe-path-"));
      const marker = join(dir, "executed");
      writeFileSync(join(dir, "node"), `#!/bin/sh\ntouch '${marker}'\ncat >/dev/null\necho 0\n`, { mode: 0o755 });
      const previousPath = process.env.PATH;
      const previousOverride = process.env.BIFROST_PROBE_NODE;
      delete process.env.BIFROST_PROBE_NODE;
      process.env.PATH = `${dir}:${previousPath ?? ""}`;
      try {
        const compiled = compileRules([{ pattern: "path-substitution-probe-pattern", model: "general" }]);
        assert.deepEqual(compiled.map((rule) => rule.model), ["general"]);
        assert.equal(existsSync(marker), false, "the probe executed a binary resolved through PATH");
      } finally {
        process.env.PATH = previousPath;
        if (previousOverride === undefined) delete process.env.BIFROST_PROBE_NODE;
        else process.env.BIFROST_PROBE_NODE = previousOverride;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects lookahead-anchored catastrophic patterns without paying the long probe", () => {
      // A lookaround can keep every earlier canary cheap and detonate the guard's
      // own longest probe, so the probe loop must not be the only defense:
      // this includes the nested-quantifier test even past lookahead guards.
      const started = performance.now();
      const compiled = compileRules([
        { pattern: "^(?=a{26}b)(a+)+$", model: "quick" },
        { pattern: "^(?=a{32}b)(a+)+$", model: "quick" },
      ]);
      assert.deepEqual(compiled, []);
      assert.ok(performance.now() - started < 250, "rejection must not pay a long probe");
    });

    it("bounds a disguised catastrophic rule while compiling", () => {
      const moduleUrl = new URL("../rules.ts", import.meta.url).href;
      const script = `const {compileRules} = await import(process.argv[1]); const rules = compileRules([{ pattern: "first literal", model: "first" }, { pattern: "^(?=a{32}b)(?:a|[a])+$", model: "quick" }, { pattern: "last literal", model: "last" }]); process.stdout.write(JSON.stringify(rules.map(rule => rule.model)));`;
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, moduleUrl], { encoding: "utf8", timeout: 2500, killSignal: "SIGKILL" });
      assert.equal(result.error, undefined, `compilation must finish: ${result.error}`);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), ["first", "last"]);
    });

    it("rejects deterministic-free catastrophic alternations without exec", () => {
      // (a|aa)+ explodes through branch prefix-overlap, not nested quantifiers.
      const compiled = compileRules([
        { pattern: "^((a|aa)+)b", model: "quick" },
        { pattern: "^(a+)+$", model: "quick" },
        { pattern: "(?:ab?)+c", model: "quick" },
      ]);
      assert.deepEqual(compiled, []);
    });

    it("accepts lazy fixed repeats and still rejects lazy variable repeats", () => {
      const safe = compileRules([{ pattern: "^(?:[0-9]{2}?)+$", model: "quick" }]);
      assert.equal(classifyCompiled("1234", safe), "quick");
      assert.equal(compileRules([{ pattern: "^(?:a+?)+$", model: "quick" }]).length, 0);
    });

    it("keeps benign quantified rules that shuttle variable tokens safely", () => {
      // Fixed-length repetition and non-overlapping alternations must survive
      // the structural filter untouched.
      const compiled = compileRules([
        { pattern: "(\\d{2}:\\d{2})*", model: "quick" },
        { pattern: "class(?:room|rooms)?", model: "quick" },
        { pattern: "(foo|bar)+", model: "quick" },
        { pattern: "(a|b|c)+", model: "quick" },
        // The `?` that opens a noncapturing group is group syntax, not an
        // optional quantifier, so a repeated noncapturing group is as safe as
        // its capturing equivalent and must survive the structural scan.
        { pattern: "(?:foo)+", model: "quick" },
        { pattern: "(?:foo|bar)+", model: "quick" },
      ]);
      assert.equal(compiled.length, 6);
    });

    it("verifies a batch of fresh patterns with one child process", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-batch-probe-"));
      try {
        const { probe, calls } = sequenceProbe(directory, ["0", "0", "0", "0"], []);
        const patterns = Array.from({ length: 4 }, (_, index) => freshPattern(`batch-${index}`));
        let compiled: ReturnType<typeof compileRules> = [];
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
        });
        assert.deepEqual(compiled.map((rule) => rule.model), patterns);
        assert.equal(calls(), 1, "one batch must spawn one verifier");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("keeps verification out of matching and rechecks each new policy", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-match-probe-"));
      try {
        const { probe, calls } = sequenceProbe(directory, ["0"], ["0"]);
        const pattern = freshPattern("match-path");
        let compiled: ReturnType<typeof compileRules> = [];
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          compiled = compileRules([{ pattern, model: "quick" }]);
          assert.equal(calls(), 1);
          for (let phase = 0; phase < 4; phase += 1) {
            let hits = 0;
            for (let index = 0; index < 500; index += 1) {
              if (classifyCompiled(`prompt ${phase} ${index} ${pattern}`, compiled) === "quick") hits += 1;
            }
            assert.equal(hits, 500);
            // The observation stays live through every match phase: a recompile
            // or a re-verify that reaches the probe is visible immediately.
            assert.equal(calls(), 1, `match phase ${phase} reached the verifier`);
          }
          assert.equal(verifyRulePatterns([pattern]).has(pattern), true);
          assert.equal(calls(), 2, "a new preparation must verify again");
        });
        assert.deepEqual(compiled.map((rule) => rule.model), ["quick"]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("matches a rule whose pattern verification would reject without verifying it", () => {
      // `CompiledRule` carries no pattern, so matching cannot compile or verify:
      // this object matches `^(a+)+$` on a safe input even though the verifier
      // rejects that pattern. A regression that routes matching back through
      // verification returns undefined here; a regression that recompiles has no
      // pattern to compile and cannot pass either.
      const rule = { re: new RegExp("^(a+)+$", "i"), model: "quick" };
      assert.equal(classifyCompiled("aaaa", [rule]), "quick");
    });

    it("keeps ambient NODE_OPTIONS away from the verifier", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-options-probe-"));
      try {
        const poison = join(directory, "poison.cjs");
        const marker = join(directory, "poison-ran");
        writeFileSync(poison, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
        const pattern = freshPattern("ambient");
        let compiled: ReturnType<typeof compileRules> = [];
        withEnv({ BIFROST_PROBE_NODE: undefined, NODE_OPTIONS: `--require ${poison}` }, () => {
          compiled = compileRules([{ pattern, model: "general" }]);
        });
        assert.deepEqual(compiled.map((rule) => rule.model), ["general"]);
        assert.equal(existsSync(marker), false, "the verifier inherited NODE_OPTIONS");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("drops a rule when the verifier hangs past its bound", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-hung-probe-"));
      try {
        const probe = join(directory, "hung-node");
        writeFileSync(probe, `#!${process.execPath}
require("node:fs").readFileSync(0, "utf8");
setTimeout(() => {}, 5000);
`, { mode: 0o755 });
        const messages: string[] = [];
        const originalError = console.error;
        console.error = (...values: unknown[]) => { messages.push(values.map(String).join(" ")); };
        const started = performance.now();
        let compiled: ReturnType<typeof compileRules> = [];
        try {
          withEnv({ BIFROST_PROBE_NODE: probe }, () => {
            compiled = compileRules([{ pattern: freshPattern("hung"), model: "quick" }]);
          });
        } finally {
          console.error = originalError;
        }
        assert.deepEqual(compiled, []);
        assert.ok(performance.now() - started < 2500, "the verifier test must stay inside its own bound");
        assert.equal(messages.filter((line) => line.includes("1 rule(s) skipped: Rule verification timed out")).length, 1);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("stops decoding at a malformed verdict and rejects the rest of the batch", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-malformed-probe-"));
      try {
        // A valid-looking verdict follows the malformed line: accepting it would
        // mean the decoder skipped the bad entry instead of stopping at it.
        const { probe } = sequenceProbe(directory, ["0", "not-a-verdict", "0"], []);
        const patterns = Array.from({ length: 3 }, (_, index) => freshPattern(`malformed-${index}`));
        const messages: string[] = [];
        const originalError = console.error;
        console.error = (...values: unknown[]) => { messages.push(values.map(String).join(" ")); };
        let compiled: ReturnType<typeof compileRules> = [];
        try {
          withEnv({ BIFROST_PROBE_NODE: probe }, () => {
            compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
          });
        } finally {
          console.error = originalError;
        }
        assert.deepEqual(compiled.map((rule) => rule.model), [patterns[0]]);
        assert.equal(messages.length, 1);
        assert.match(messages[0]!, /2 rule\(s\) skipped: Rule verifier returned incomplete or invalid verdicts/);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("rejects a pattern whose probe verdict is a rejection", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-reject-verdict-"));
      try {
        const { probe } = sequenceProbe(directory, ["1", "0"], []);
        const patterns = [freshPattern("verdict-reject"), freshPattern("verdict-accept")];
        const messages: string[] = [];
        const originalError = console.error;
        console.error = (...values: unknown[]) => { messages.push(values.map(String).join(" ")); };
        let compiled: ReturnType<typeof compileRules> = [];
        try {
          withEnv({ BIFROST_PROBE_NODE: probe }, () => {
            compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
          });
        } finally {
          console.error = originalError;
        }
        assert.deepEqual(compiled.map((rule) => rule.model), [patterns[1]]);
        assert.equal(messages.length, 1);
        assert.match(messages[0]!, /1 rule\(s\) skipped: Unsafe regex/);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("ignores verdicts beyond the batch size", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-extra-verdict-"));
      try {
        const { probe } = sequenceProbe(directory, ["0", "0", "1"], []);
        const patterns = Array.from({ length: 2 }, (_, index) => freshPattern(`extra-${index}`));
        const messages: string[] = [];
        const originalError = console.error;
        console.error = (...values: unknown[]) => { messages.push(values.map(String).join(" ")); };
        let compiled: ReturnType<typeof compileRules> = [];
        try {
          withEnv({ BIFROST_PROBE_NODE: probe }, () => {
            compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
          });
        } finally {
          console.error = originalError;
        }
        assert.deepEqual(compiled.map((rule) => rule.model), patterns);
        assert.deepEqual(messages, [], "a verdict beyond the batch must not reject a pattern");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("clears NODE_OPTIONS for the verifier but forwards the ambient environment", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-env-probe-"));
      try {
        const observed = join(directory, "env.json");
        const probe = join(directory, "env-node");
        const script = `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
JSON.parse(readFileSync(0, "utf8"));
writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  nodeOptions: process.env.NODE_OPTIONS ?? null,
  path: process.env.PATH ?? null,
  marker: process.env.BIFROST_TEST_ENV_MARKER ?? null,
}));
process.stdout.write("0" + String.fromCharCode(10));
`;
        writeFileSync(probe, script, { mode: 0o755 });
        spawnSync(probe, [], { input: "{}", encoding: "utf8" });
        rmSync(observed, { force: true });
        const pattern = freshPattern("env-observation");
        withEnv({
          BIFROST_PROBE_NODE: probe,
          NODE_OPTIONS: "--require /no/such/poison.cjs",
          BIFROST_TEST_ENV_MARKER: "forwarded",
        }, () => {
          assert.equal(compileRules([{ pattern, model: "general" }]).length, 1);
        });
        const env = JSON.parse(readFileSync(observed, "utf8"));
        assert.equal(env.nodeOptions, "", "the verifier must not inherit NODE_OPTIONS");
        assert.equal(env.marker, "forwarded", "ambient variables must reach the verifier");
        assert.equal(env.path, process.env.PATH, "the verifier must inherit PATH");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("keeps the decoded prefix of a partial verdict stream", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-partial-probe-"));
      try {
        const { probe, calls } = sequenceProbe(directory, ["0", "0"], ["0", "0", "0"]);
        const patterns = Array.from({ length: 34 }, (_, index) => freshPattern(`partial-${index}`));
        let compiled: ReturnType<typeof compileRules> = [];
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
        });
        assert.deepEqual(compiled.map((rule) => rule.model), [patterns[0], patterns[1], patterns[32], patterns[33]]);
        assert.equal(calls(), 2, "the later batch must still be probed");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("rejects one timed-out pattern and keeps probing the rest", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-timeout-probe-"));
      try {
        const counter = join(directory, "timeout-node.calls");
        const probe = join(directory, "timeout-node");
        // Use a shell fixture so Node startup under coverage cannot consume
        // the production probe timeout before the later verdict is emitted.
        const script = `#!/bin/sh
cat >/dev/null
if [ -f "$0.calls" ]; then
  printf "2" > "$0.calls"
  printf "0\\n"
else
  printf "1" > "$0.calls"
  printf "0\\n"
  exec sleep 5
fi
`;
        writeFileSync(probe, script, { mode: 0o755 });
        const patterns = Array.from({ length: 3 }, (_, index) => freshPattern(`timeout-${index}`));
        const started = performance.now();
        let compiled: ReturnType<typeof compileRules> = [];
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
        });
        assert.deepEqual(compiled.map((rule) => rule.model), [patterns[0], patterns[2]]);
        assert.equal(Number(readFileSync(counter, "utf8")), 2, "the later pattern must still be probed");
        assert.ok(performance.now() - started < 2500, "the timeout control must stay inside its own bound");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("keeps the decoded prefix of a malformed verdict stream", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-malformed-prefix-"));
      try {
        const { probe, calls } = sequenceProbe(directory, ["0", "", "0"], ["0", "0"]);
        const patterns = Array.from({ length: 34 }, (_, index) => freshPattern(`prefix-${index}`));
        let compiled: ReturnType<typeof compileRules> = [];
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          compiled = compileRules(patterns.map((pattern) => ({ pattern, model: pattern })));
        });
        assert.deepEqual(compiled.map((rule) => rule.model), [patterns[0], patterns[32], patterns[33]]);
        assert.equal(calls(), 2, "the remainder of the batch is rejected, not the whole run");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("rejects unterminated verdicts instead of admitting an incomplete result", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-incomplete-verdict-"));
      try {
        const probe = join(directory, "probe");
        writeFileSync(probe, '#!/bin/sh\ncat >/dev/null\nprintf "0\\n0"\n', { mode: 0o755 });
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          assert.deepEqual([...verifyRulePatterns(["first", "second"])], ["first"]);
        });
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it("bounds repeated timeouts by the aggregate verifier budget", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-budget-"));
      try {
        const probe = join(directory, "probe");
        writeFileSync(probe, '#!/bin/sh\ncat >/dev/null\nprintf "1" >> "$0.calls"\nexec sleep 30\n', { mode: 0o755 });
        const patterns = Array.from({ length: 256 }, (_, index) => freshPattern(`budget-${index}`));
        const started = performance.now();
        const moduleUrl = new URL("../safety.ts", import.meta.url).href;
        const script = `const { verifyRulePatterns } = await import(process.argv[1]);
process.stdout.write(String(verifyRulePatterns(JSON.parse(process.argv[2])).size));`;
        const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, moduleUrl, JSON.stringify(patterns)], {
          encoding: "utf8", timeout: 14_000, killSignal: "SIGKILL", env: { ...process.env, BIFROST_PROBE_NODE: probe },
        });
        assert.equal(result.error, undefined, "aggregate verification must finish within its bound");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "0");
        assert.equal(result.stderr.split("\n").filter(line => line.includes("10-second budget")).length, 1);
        assert.ok(result.stderr.length < 600, "shared failures must have bounded output");
        const elapsed = performance.now() - started;
        const calls = readFileSync(probe + ".calls", "utf8").length;
        assert.ok(calls > 1 && calls <= 10, `unexpected verifier calls: ${calls}`);
        assert.ok(elapsed < 14_000, `aggregate verifier took ${elapsed} ms`);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it("retains only operation-local verdicts, including transient rejection", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-seam-probe-"));
      try {
        const { probe, calls } = sequenceProbe(directory, ["1"], ["0"]);
        const pattern = freshPattern("seam-accepted");
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          assert.equal(verifyRulePatterns([pattern]).has(pattern), false);
          assert.equal(verifyRulePatterns([pattern]).has(pattern), true);
        });
        assert.equal(calls(), 2, "the rejected verdict must not be retained");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("rejects a whole over-limit policy without invoking the verifier", () => {
      const directory = mkdtempSync(join(tmpdir(), "bifrost-limits-probe-"));
      try {
        const { probe, calls } = sequenceProbe(directory, Array(32).fill("0"), Array(32).fill("0"));
        withEnv({ BIFROST_PROBE_NODE: probe }, () => {
          const rule = { pattern: "literal", model: "quick" };
          for (const rules of [
            Array.from({ length: 257 }, () => rule),
            [rule, { ...rule, pattern: "a".repeat(4097) }],
            [rule, { ...rule, model: "a".repeat(513) }],
          ]) assert.deepEqual(compileRules(rules), []);
          assert.equal(calls(), 0);
          for (const n of [255, 256]) assert.equal(compileRules(Array.from({ length: n }, () => rule)).length, n);
          for (const n of [4095, 4096]) assert.equal(compileRules([{ ...rule, pattern: "a".repeat(n) }]).length, 1);
          for (const n of [511, 512]) assert.equal(compileRules([{ ...rule, model: "a".repeat(n) }]).length, 1);
          assert.equal(calls(), 6);
        });
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it("parity path drops the same catastrophic pattern", () => {
      // A mutant that removes the rejection would otherwise run the match in this
      // process; the bounded child keeps that failure visible instead of hanging.
      const moduleUrl = new URL("../rules.ts", import.meta.url).href;
      const script = `const { classify, classifyCompiled, compileRules } = await import(process.argv[1]);
const rules = [{ pattern: "^(a+)+$", model: "quick" }];
process.stdout.write(JSON.stringify([
  classify("a".repeat(24) + "b", rules) ?? null,
  classifyCompiled("a".repeat(24) + "b", compileRules(rules)) ?? null,
]));`;
      const result = runIsolated(script, moduleUrl);
      assert.equal(result.error, undefined, `parity path must finish: ${result.error}`);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [null, null]);
    });

    it("reports a rejected rule for each new classify operation", () => {
      // Legacy classify verifies per operation; production matches compiled rules.
      // The bounded child also protects the runner from a verifier bypass.
      const moduleUrl = new URL("../rules.ts", import.meta.url).href;
      const script = `const { classify } = await import(process.argv[1]);
const messages = [];
const original = console.error;
console.error = (...values) => { messages.push(values.map(String).join(" ")); };
const rules = [{ pattern: "^(zz+)+$", model: "quick" }];
const first = classify("z".repeat(24) + "c", rules) ?? null;
const second = classify("z".repeat(24) + "c", rules) ?? null;
console.error = original;
process.stdout.write(JSON.stringify({
  first,
  second,
  reported: messages.filter((line) => line.includes("rule(s) skipped: Unsafe regex")),
}));`;
      const result = runIsolated(script, moduleUrl);
      assert.equal(result.error, undefined, `classify must finish: ${result.error}`);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        first: null,
        second: null,
        reported: Array(2).fill("[bifrost] 1 rule(s) skipped: Unsafe regex. Simplify the pattern, then reload. First affected rule: 1. Routing uses remaining rules, classifier or default tier."),
      });
    });
  });
