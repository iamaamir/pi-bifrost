import assert from "node:assert/strict";
import { it } from "node:test";

const headers = (used: string, duration = "300", reset = "1000") => ({ "x-codex-primary-used-percent": used,
  "x-codex-primary-window-minutes": duration, "x-codex-primary-reset-at": reset });

for (const [used, threshold, pressured] of [
    ["70", 0.3, true], ["69.999999", 0.3, false], ["70.000001", 0.3, true],
    ["75", 0.25, true], ["74.999999", 0.25, false], ["75.000001", 0.25, true],
    ["69.9", 0.301, true], ["0", 1, true], ["100", 0, true],
  ] as const) {
  it(`D451 decoder preserves strict decimal ${used}`, async () => {
    const { decodeCodexAllowanceHeaders: decode } = await import("../protocols/codex.ts");
    const facts = decode(headers(used), 1000);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]!.remaining <= threshold, pressured, `strict decimal ${used}`);
  });
}
for (const used of [" 70", "+70", "070", "7e1", "70.0000001", "NaN", "Infinity", "100.000001", "-1", ".5"]) {
  it(`D451 decoder rejects used percent ${JSON.stringify(used)}`, async () => {
    const { decodeCodexAllowanceHeaders: decode } = await import("../protocols/codex.ts");
    assert.deepEqual(decode(headers(used), 1000), []);
  });
}
for (const reset of ["", "1.1", "1e6", "-1", "NaN", "9999999999999999", "1"]) {
  it(`D451 decoder rejects reset ${JSON.stringify(reset)}`, async () => {
    const { decodeCodexAllowanceHeaders: decode } = await import("../protocols/codex.ts");
    assert.deepEqual(decode(headers("70", "300", reset), 1000), []);
  });
}
it("D451 decoder keeps duration identity and rejects ambiguous or foreign families", async () => {
  const { decodeCodexAllowanceHeaders: decode } = await import("../protocols/codex.ts");
  assert.deepEqual(decode({ ...headers("70", "10080"), "x-codex-secondary-used-percent": "80", "x-codex-secondary-window-minutes": "300", "x-codex-secondary-reset-at": "2000" }, 1000).map(x => x.id), ["weekly", "5h"]);
  assert.deepEqual(decode({ ...headers("70"), "x-codex-secondary-used-percent": "80", "x-codex-secondary-window-minutes": "300", "x-codex-secondary-reset-at": "2000" }, 1000), [], "duplicate duration stays ambiguous");
  assert.deepEqual(decode({ ...headers("70"), "x-codex-secondary-used-percent": "bad", "x-codex-secondary-window-minutes": "300" }, 1000), [], "malformed duplicate cannot re-age an ambiguous window");
  assert.equal(decode({ ...headers("70"), "x-codex-secondary-used-percent": "bad", "x-codex-secondary-window-minutes": "10080" }, 1000).length, 1, "malformed independent peer cannot erase valid lexical fact");
  assert.deepEqual(decode({ "x-codex-other-primary-used-percent": "70", "x-codex-other-primary-window-minutes": "300", "x-codex-other-primary-reset-at": "1000" }, 1000), [], "foreign family duration grants no default-bucket identity");
});

it("Codex protocol exposes its bounded header and window inventory", async () => {
  const { codexHeaderNames, codexWindowIds } = await import("../protocols/codex.ts");
  assert.deepEqual(codexWindowIds, ["5h", "weekly"]);
  assert.deepEqual(codexHeaderNames, [
    "x-codex-primary-used-percent", "x-codex-primary-window-minutes", "x-codex-primary-reset-at",
    "x-codex-secondary-used-percent", "x-codex-secondary-window-minutes", "x-codex-secondary-reset-at",
  ]);
});
