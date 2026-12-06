import assert from "node:assert/strict";
import { it } from "node:test";
import { decodeCodexUsage, codexWindowIds } from "../protocols/codex.ts";

const observedAt = 1_000;
const accountId = "fixture-account";
const window = (limit_window_seconds: number, used_percent = 75, reset_at = 2) => ({ limit_window_seconds, used_percent, reset_at });
const decode = (rate_limit: unknown, expectedAccount = accountId, account = expectedAccount) =>
  decodeCodexUsage({ account_id: account, rate_limit }, observedAt, expectedAccount);

it("decodes only explicit five-hour and weekly Codex windows bound to expected account", () => {
  const facts = decode({ primary_window: window(18_000), secondary_window: window(604_800, 25) });
  assert.deepEqual(facts, [
    { id: "5h", remaining: 0.25, resetsAt: 2_000 },
    { id: "weekly", remaining: 0.75, resetsAt: 2_000 },
  ]);
  assert.deepEqual(codexWindowIds, ["5h", "weekly"]);
  assert.deepEqual(decode({ primary_window: window(18_000) }, accountId, "other-account"), [], "account mismatch fails closed");
  assert.deepEqual(decodeCodexUsage({ rate_limit: { primary_window: window(18_000) } }, observedAt, accountId), [], "missing account echo fails closed");
});

it("CR504 Codex decimal ratios retain exact threshold equality", () => {
  assert.equal(decode({ primary_window: window(18000, 80.1) })[0]!.remaining, 0.199, "inclusive decimal ratio must preserve exact equality");
  assert.ok(decode({ primary_window: window(18000, 80.100000001) })[0]!.remaining < 0.199);
  assert.ok(decode({ primary_window: window(18000, 80.099999999) })[0]!.remaining > 0.199);
  assert.equal(decode({ primary_window: window(18000, 0) })[0]!.remaining, 1);
  assert.equal(decode({ primary_window: window(18000, 100) })[0]!.remaining, 0);
  assert.equal(decode({ primary_window: window(18000, 1e-7) })[0]!.remaining, 0.999999999);
  assert.equal(decode({ primary_window: window(18000, Number.MIN_VALUE) })[0]!.remaining, 1);
});

it("CR504 preserves verified peers but rejects ambiguous duplicate identity", () => {
  const valid = window(18_000, 90);
  const malformed = window(604_800, 101);
  const expected = [{ id: "5h", remaining: 0.1, resetsAt: 2000 }];
  assert.deepEqual(decode({ primary_window: valid, secondary_window: malformed }), expected,
    "malformed independent weekly window must not erase valid five-hour pressure");
  assert.deepEqual(decode({ primary_window: malformed, secondary_window: valid }), expected,
    "malformed primary must not erase valid independent secondary");
  assert.deepEqual(decode({ primary_window: valid, secondary_window: window(18_000, 101) }), [],
    "duplicate identity remains ambiguous even when one window is malformed");
});

it("rejects malformed, expired, duplicate, and unknown windows", () => {
  assert.deepEqual(decode({ primary_window: window(18_000, 101) }), []);
  assert.deepEqual(decode({ primary_window: window(18_000, 50, 1) }), []);
  assert.deepEqual(decode({ primary_window: window(18_000), secondary_window: window(18_000) }), []);
  assert.deepEqual(decode({ primary_window: window(90) }), []);
  assert.deepEqual(decode(null), []);
});
