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

it("rejects malformed, expired, duplicate, and unknown windows", () => {
  assert.deepEqual(decode({ primary_window: window(18_000, 101) }), []);
  assert.deepEqual(decode({ primary_window: window(18_000, 50, 1) }), []);
  assert.deepEqual(decode({ primary_window: window(18_000), secondary_window: window(18_000) }), []);
  assert.deepEqual(decode({ primary_window: window(90) }), []);
  assert.deepEqual(decode(null), []);
});
