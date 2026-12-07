import assert from "node:assert/strict";
import { test } from "node:test";
import { economicsSectionEvidence } from "../diagnostics.ts";

test("reserve section disabled tracks reserve scope, not Dimout enablement", () => {
  assert.equal(economicsSectionEvidence("invalid", { enabled: true }).reason, "invalid_policy");
  assert.equal(economicsSectionEvidence("off", { enabled: true }).status, "disabled");
  assert.notEqual(economicsSectionEvidence("observe", { enabled: false }).status, "disabled");
  assert.notEqual(economicsSectionEvidence("policy", { enabled: false }).status, "disabled");
  assert.equal(economicsSectionEvidence("observe", { enabled: false }).status, "partial");
});
