import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { boundedClassifierPrompt, CLASSIFIER_PROMPT_MAX_CHARS, classifierCacheEnabled, classifierCacheKey } from "../classifier-semantics.ts";
import type { BifrostConfig } from "../config.ts";

describe("boundedClassifierPrompt", () => {
  it("keeps short prompts intact and slices long ones for classifiers", () => {
    assert.equal(boundedClassifierPrompt("short prompt"), "short prompt");
    const long = "x".repeat(CLASSIFIER_PROMPT_MAX_CHARS + 50);
    assert.equal(boundedClassifierPrompt(long).length, CLASSIFIER_PROMPT_MAX_CHARS);
  });
});

function config(systemPrompt: string): BifrostConfig {
  return {
    models: { quick: "provider/quick", general: "provider/general" },
    default: "general",
    classifier: { backend: "prompt", model: "provider/classifier", systemPrompt },
  };
}

describe("classifierCacheEnabled", () => {
  it("does not reuse a decision when the default Pi catalog model can change", () => {
    const floating: BifrostConfig = { models: { general: ["chat/a"] }, classifier: { backend: "pi-native" } };
    assert.equal(classifierCacheEnabled(floating, "pi-native"), false);
    assert.equal(classifierCacheEnabled({ ...floating, classifier: { piNative: { model: "typesafe/jev-latest" } } }, "pi-native"), true);
    assert.equal(classifierCacheEnabled(floating, "typesafe"), true);
    assert.equal(classifierCacheEnabled({ ...floating, cache: { enabled: false } }, "typesafe"), false);
  });
});

describe("classifier cache semantic key", () => {
  it("changes when prompt-classifier instructions change without persisting them", () => {
    const first = classifierCacheKey(config("private instruction alpha"), ["quick", "general"]);
    const second = classifierCacheKey(config("private instruction beta"), ["quick", "general"]);
    assert.notEqual(first, second);
    assert.doesNotMatch(first, /private instruction/);
    assert.match(first, /^[a-f0-9]{64}$/);
  });

  it("invalidates keys written with unordered prompt normalization", () => {
    const legacyKey = "20ca1b5fb50ff561c09ac4a56fcdb53dfa9b49fbed7420d07bc72278027b009a"; // Base implementation, same fixture.
    assert.notEqual(classifierCacheKey(config("private instruction alpha"), ["quick", "general"]), legacyKey);
  });

  it("changes when TypeSafe credentials become available", () => {
    const typesafe: BifrostConfig = {
      ...config("same"),
      classifier: { ...config("same").classifier, backend: "typesafe" },
    };
    const fallbackOnly = classifierCacheKey(typesafe, ["quick", "general"], {
      typesafeCredentialAvailable: false,
    });
    const active = classifierCacheKey(typesafe, ["quick", "general"], {
      typesafeCredentialAvailable: true,
    });
    assert.notEqual(fallbackOnly, active);
  });

  it("changes with the configured pi-native model and an explicitly supplied resolved id", () => {
    const native: BifrostConfig = {
      models: { quick: ["chat/a"] },
      classifier: { backend: "pi-native", piNative: { model: "typesafe/jev-latest" } },
    };
    const changed: BifrostConfig = {
      ...native,
      classifier: { backend: "pi-native", piNative: { model: "typesafe/jev-9" } },
    };
    assert.notEqual(classifierCacheKey(native, ["quick"]), classifierCacheKey(changed, ["quick"]));
    assert.notEqual(classifierCacheKey(native, ["quick"]), classifierCacheKey(native, ["quick"], { piNativeModel: "typesafe/jev-9" }));
  });

  it("is stable for criteria with different property insertion order", () => {
    const first: BifrostConfig = {
      ...config("same"),
      classifier: { ...config("same").classifier, criteria: { quick: "bounded", general: "normal" } },
    };
    const second: BifrostConfig = {
      ...config("same"),
      classifier: { ...config("same").classifier, criteria: { general: "normal", quick: "bounded" } },
    };
    assert.equal(classifierCacheKey(first, ["quick", "general"]), classifierCacheKey(second, ["quick", "general"]));
  });
});

it("bypasses the shared cache when fixed TypeSafe conversation context is enabled", () => {
  const config: BifrostConfig = { classifier: { backend: "typesafe", context: { enabled: true } } };
  assert.equal(classifierCacheEnabled(config, "typesafe"), true);
  assert.equal(classifierCacheEnabled(config, "typesafe", true), false);
  assert.equal(classifierCacheEnabled({ classifier: { backend: "typesafe", context: { enabled: false } } }, "typesafe"), true);
  assert.equal(classifierCacheEnabled({ classifier: { backend: "pi-native", piNative: { model: "fixture/jev" } } }, "pi-native"), true);
});
