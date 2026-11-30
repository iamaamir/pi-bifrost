import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  matchScope,
  type DispatchScope,
  type EconomicHostCapabilities,
  type EconomicScope,
} from "../scope.ts";

const noAccountDispatch: EconomicHostCapabilities = { accountDispatch: false };
const accountDispatch: EconomicHostCapabilities = { accountDispatch: true };

function candidate(overrides: Partial<DispatchScope> = {}): DispatchScope {
  return { model: "example/large", provider: "example", ...overrides };
}

describe("matchScope", () => {
  describe("model scope", () => {
    const scope: EconomicScope = { kind: "model", model: "example/large" };

    it("matches the exact model when the candidate provider is the model prefix", () => {
      assert.equal(matchScope(scope, candidate(), noAccountDispatch), true);
    });

    it("does not match a different model from the same provider", () => {
      assert.equal(matchScope(scope, candidate({ model: "example/small" }), noAccountDispatch), false);
    });

    it("does not match when the candidate provider contradicts the model prefix", () => {
      assert.equal(matchScope(scope, candidate({ provider: "other" }), noAccountDispatch), false);
    });

    it("ignores account dispatch capability and candidate account bindings", () => {
      const bound = candidate({ accountBinding: { accountRef: "acct", epoch: "1" } });
      assert.equal(matchScope(scope, bound, noAccountDispatch), true);
      assert.equal(matchScope(scope, bound, accountDispatch), true);
    });
  });

  describe("provider scope", () => {
    const scope: EconomicScope = { kind: "provider", provider: "example" };

    it("matches any model from the declared provider", () => {
      assert.equal(matchScope(scope, candidate({ model: "example/small" }), noAccountDispatch), true);
    });

    it("does not match a different provider", () => {
      assert.equal(matchScope(scope, candidate({ model: "other/large", provider: "other" }), noAccountDispatch), false);
    });
  });

  describe("account scope", () => {
    const scope: EconomicScope = { kind: "account", provider: "example", accountRef: "team-a", epoch: "2026-11" };

    it("matches the provider and the exact account binding", () => {
      const bound = candidate({ accountBinding: { accountRef: "team-a", epoch: "2026-11" } });
      assert.equal(matchScope(scope, bound, accountDispatch), true);
    });

    it("does not match a different account reference", () => {
      const bound = candidate({ accountBinding: { accountRef: "team-b", epoch: "2026-11" } });
      assert.equal(matchScope(scope, bound, accountDispatch), false);
    });

    it("does not match a different account epoch", () => {
      const bound = candidate({ accountBinding: { accountRef: "team-a", epoch: "2026-10" } });
      assert.equal(matchScope(scope, bound, accountDispatch), false);
    });

    it("reports unsupported when the host cannot dispatch account bindings", () => {
      const bound = candidate({ accountBinding: { accountRef: "team-a", epoch: "2026-11" } });
      assert.equal(matchScope(scope, bound, noAccountDispatch), "unsupported");
    });

    it("reports unsupported when an account-capable host sees no candidate binding", () => {
      assert.equal(matchScope(scope, candidate(), accountDispatch), "unsupported");
    });

    it("prefers the provider mismatch over the capability outcome", () => {
      const otherProvider = candidate({ model: "other/large", provider: "other" });
      assert.equal(matchScope(scope, otherProvider, noAccountDispatch), false);
      assert.equal(matchScope(scope, otherProvider, accountDispatch), false);
    });

    it("prefers the provider mismatch over a missing binding", () => {
      assert.equal(matchScope(scope, candidate({ model: "other/large", provider: "other" }), accountDispatch), false);
    });
  });
});
