import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deepFreeze } from "../immutability.ts";

describe("deepFreeze", () => {
  it("freezes nested objects and arrays in place and returns the same reference", () => {
    const value = { list: [{ id: "one" }], nested: { period: { id: "p1" } } };
    const frozen = deepFreeze(value);

    assert.equal(frozen, value);
    assert.equal(Object.isFrozen(frozen), true);
    assert.equal(Object.isFrozen(frozen.list), true);
    assert.equal(Object.isFrozen(frozen.list[0]), true);
    assert.equal(Object.isFrozen(frozen.nested.period), true);
  });

  it("leaves primitives alone and is idempotent for an already frozen tree", () => {
    assert.equal(deepFreeze(7), 7);
    assert.equal(deepFreeze("text"), "text");

    const value = deepFreeze({ id: "frozen" });
    assert.equal(deepFreeze(value), value);
    assert.equal(Object.isFrozen(value), true);
  });
});
