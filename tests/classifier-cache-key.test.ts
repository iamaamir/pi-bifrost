import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { boundedClassifierPrompt, CLASSIFIER_PROMPT_MAX_CHARS, classifierCacheEnabled, classifierCacheKey } from "../classifier-semantics.ts";
import { MAX_CLASSIFIER_PROMPT_CHARS } from "../config.ts";
import type { BifrostConfig } from "../config.ts";

describe("boundedClassifierPrompt", () => {
  it("keeps short prompts intact and slices long ones for classifiers", () => {
    const short = boundedClassifierPrompt("short prompt");
    assert.equal(short.prompt, "short prompt");
    assert.equal(short.truncated, false);
    assert.equal(short.originalChars, "short prompt".length);

    const long = "x".repeat(CLASSIFIER_PROMPT_MAX_CHARS + 50);
    const bounded = boundedClassifierPrompt(long);
    assert.equal(bounded.prompt.length, CLASSIFIER_PROMPT_MAX_CHARS);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.originalChars, long.length);
    assert.equal(bounded.maxChars, CLASSIFIER_PROMPT_MAX_CHARS);
  });

  it("uses an explicit maxChars cap when provided", () => {
    const bounded = boundedClassifierPrompt("abcdef", 3);
    assert.deepEqual(bounded, { prompt: "abc", truncated: true, originalChars: 6, maxChars: 3 });
    assert.deepEqual(boundedClassifierPrompt("abc", 3), { prompt: "abc", truncated: false, originalChars: 3, maxChars: 3 });
  });

  it("falls back to the default cap for invalid limits", () => {
    const long = "x".repeat(CLASSIFIER_PROMPT_MAX_CHARS + 5);
    assert.equal(boundedClassifierPrompt(long, 0).maxChars, CLASSIFIER_PROMPT_MAX_CHARS);
    assert.equal(boundedClassifierPrompt(long, -1).maxChars, CLASSIFIER_PROMPT_MAX_CHARS);
    assert.equal(boundedClassifierPrompt(long, 1.5).maxChars, CLASSIFIER_PROMPT_MAX_CHARS);
    // Above the validated ceiling the runtime must not honor the value either.
    assert.equal(boundedClassifierPrompt(long, MAX_CLASSIFIER_PROMPT_CHARS + 1).maxChars, CLASSIFIER_PROMPT_MAX_CHARS);
    assert.equal(boundedClassifierPrompt(long, Number.MAX_SAFE_INTEGER).maxChars, CLASSIFIER_PROMPT_MAX_CHARS);
  });

  it("honors the validated ceiling exactly, in UTF-16 code units", () => {
    // € is one UTF-16 code unit but three UTF-8 bytes: the ceiling is sized
    // so even this worst case stays within transport argument limits.
    const atCeiling = "€".repeat(MAX_CLASSIFIER_PROMPT_CHARS);
    const bounded = boundedClassifierPrompt(atCeiling + "x", MAX_CLASSIFIER_PROMPT_CHARS);
    assert.equal(bounded.prompt, atCeiling);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.originalChars, MAX_CLASSIFIER_PROMPT_CHARS + 1);
    assert.ok(Buffer.byteLength(bounded.prompt, "utf8") <= 128 * 1024, "worst-case UTF-8 bytes stay below the per-argument limit");
    const exact = boundedClassifierPrompt(atCeiling, MAX_CLASSIFIER_PROMPT_CHARS);
    assert.equal(exact.truncated, false);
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

  it("keeps key unchanged when maxPromptChars is absent and changes when an explicit cap is set", () => {
    const base: BifrostConfig = {
      ...config("same"),
      classifier: { ...config("same").classifier, backend: "prompt" },
    };
    const absent: BifrostConfig = {
      ...base,
      classifier: { ...base.classifier! },
    };
    const explicit: BifrostConfig = {
      ...base,
      classifier: { ...base.classifier!, maxPromptChars: 100 },
    };
    // Absent field must keep the pre-change hash for this fixture. The
    // expected value is reconstructed from the merge-base serialization
    // (sorted keys, undefined omitted, no maxPromptChars field) rather than
    // copied from the current implementation, so inserting a default cap
    // into the key turns this red.
    const preChangeSemantics = {
      cachePromptNormalizationVersion: 2,
      instructionVersion: 1,
      backend: "prompt",
      model: "provider/classifier",
      systemPrompt: "same",
      typesafeModel: "jev-1.13.0",
      minConfidence: 0.8,
      typesafeCredentialAvailable: false,
      tiers: ["quick", "general"],
    };
    const sorted = Object.fromEntries(Object.entries(preChangeSemantics).sort(([a], [b]) => a.localeCompare(b)));
    const preChangeKey = createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
    assert.equal(classifierCacheKey(base, ["quick", "general"]), preChangeKey);
    assert.equal(classifierCacheKey(absent, ["quick", "general"]), preChangeKey);
    // Explicit cap is a semantic change and must invalidate cache identity.
    assert.notEqual(classifierCacheKey(base, ["quick", "general"]), classifierCacheKey(explicit, ["quick", "general"]));
  });
});

it("bypasses the shared cache when fixed TypeSafe conversation context is enabled", () => {
  const config: BifrostConfig = { classifier: { backend: "typesafe", context: { enabled: true } } };
  assert.equal(classifierCacheEnabled(config, "typesafe"), true);
  assert.equal(classifierCacheEnabled(config, "typesafe", true), false);
  assert.equal(classifierCacheEnabled({ classifier: { backend: "typesafe", context: { enabled: false } } }, "typesafe"), true);
  assert.equal(classifierCacheEnabled({ classifier: { backend: "pi-native", piNative: { model: "fixture/jev" } } }, "pi-native"), true);
});
