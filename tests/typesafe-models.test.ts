import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TYPE_SAFE_MODELS } from "../classifier-backends.ts";

describe("TypeSafe model centralization", () => {
  it("schema enum matches the centralized allowlist", () => {
    const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8")) as {
      definitions?: { ClassifierConfig?: { properties?: { typesafe?: { properties?: { model?: { enum?: string[] } } } } } };
    };
    const enumValues = schema.definitions?.ClassifierConfig?.properties?.typesafe?.properties?.model?.enum;
    assert.deepEqual(enumValues, [...TYPE_SAFE_MODELS]);
  });

  it("fake provider accepts every centralized pinned model", () => {
    const source = readFileSync(new URL("../scripts/fake-provider-server.mjs", import.meta.url), "utf8");
    for (const model of TYPE_SAFE_MODELS) {
      assert.ok(source.includes(`"${model}"`), `fake provider missing ${model}`);
    }
  });
});
