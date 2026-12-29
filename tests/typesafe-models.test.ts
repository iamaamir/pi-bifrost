import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TYPE_SAFE_MODEL, TYPE_SAFE_MODELS } from "../classifier-backends.ts";
import { validateConfig } from "../config.ts";

describe("TypeSafe model centralization", () => {
  it("schema enum matches the centralized allowlist", () => {
    const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8")) as {
      definitions?: { ClassifierConfig?: { properties?: { typesafe?: { properties?: { model?: { enum?: string[] } } } } } };
    };
    const enumValues = schema.definitions?.ClassifierConfig?.properties?.typesafe?.properties?.model?.enum;
    assert.deepEqual(enumValues, [...TYPE_SAFE_MODELS]);
  });

  it("default is the first-class 1.13 model and both pinned models are accepted by config validation", () => {
    assert.equal(TYPE_SAFE_MODEL, "jev-1.13.0");
    for (const model of TYPE_SAFE_MODELS) {
      const issues = validateConfig({ schemaVersion: 2, classifier: { backend: "typesafe", typesafe: { model } } } as any);
      assert.equal(issues.some((issue) => issue.message.includes("TypeSafe classifier model")), false, model);
    }
    // Omitted model is valid (defaults).
    const omitted = validateConfig({ schemaVersion: 2, classifier: { backend: "typesafe", typesafe: {} } } as any);
    assert.equal(omitted.some((issue) => issue.message.includes("TypeSafe classifier model")), false);
  });
});
