import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AUTHORITY_RANK, type EconomicAuthority } from "../authority.ts";

describe("declared source authority order", () => {
  it("ranks authoritative above declared above estimated", () => {
    assert.ok(AUTHORITY_RANK.authoritative > AUTHORITY_RANK.declared);
    assert.ok(AUTHORITY_RANK.declared > AUTHORITY_RANK.estimated);
  });

  it("covers exactly the three declared authority values", () => {
    assert.deepEqual(Object.keys(AUTHORITY_RANK).sort(), ["authoritative", "declared", "estimated"]);
  });

  it("accepts every declared authority and rejects an unknown value", () => {
    for (const authority of ["authoritative", "declared", "estimated"] satisfies EconomicAuthority[]) {
      assert.equal(Object.hasOwn(AUTHORITY_RANK, authority), true);
    }
    assert.equal(Object.hasOwn(AUTHORITY_RANK, "observed"), false);
    assert.equal(Object.hasOwn(AUTHORITY_RANK, ""), false);
  });

  it("is frozen so consumers cannot reorder authority at runtime", () => {
    assert.equal(Object.isFrozen(AUTHORITY_RANK), true);
  });
});
