import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { decodeKimiUsage } from "../protocols/kimi.ts";

const observedAt = Date.UTC(2029, 0, 1);
const payload = (resetTime: string, reset_time = resetTime) => ({ usage: { limit: "100", used: "90", resetTime },
  usages: { limit_7d: { used_ratio: 0.9, reset_time } } });

it("CR504 Kimi requires explicit reset timezone in both representations", () => {
  for (const date of ["2030-01-01T00:00:00", "2030-01-01", "not-a-date"]) {
    assert.deepEqual(decodeKimiUsage(payload(date), observedAt), [], "offset-free resets must not inherit the host timezone");
    assert.deepEqual(decodeKimiUsage(payload("2030-01-01T00:00:00Z", date), observedAt), []);
  }
  assert.deepEqual(decodeKimiUsage(payload("2030-01-01T00:00:00Z", "2030-01-01T02:00:00+02:00"), observedAt),
    [{ id: "weekly", remaining: 0.1, resetsAt: Date.UTC(2030, 0, 1) }]);
});

it("CR504 Kimi reset parsing is invariant across host timezones", () => {
  const module = new URL("../protocols/kimi.ts", import.meta.url).href;
  const script = `import {decodeKimiUsage} from ${JSON.stringify(module)};
    const values = ${JSON.stringify([payload("2030-01-01T00:00:00"), payload("2030-01-01T00:00:00Z"), payload("2030-01-01T02:00:00+0200")])};
    console.log(JSON.stringify(values.map(value => decodeKimiUsage(value, ${observedAt}))));`;
  const results = ["UTC", "America/New_York"].map(TZ => JSON.parse(execFileSync(process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script], { env: { ...process.env, TZ }, encoding: "utf8" })));
  assert.deepEqual(results[0], results[1], "reset deadlines must not depend on host timezone");
  assert.deepEqual(results[0][0], []);
});
