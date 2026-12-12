import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createProvider } from "@earendil-works/pi-ai";

function contextProviders(pi) {
  const baseUrl = process.env.BIFROST_TEST_ALLOWED_ORIGIN + "/v1";
  const model = {
    type: "classifier", id: "fixture-jev", name: "Fixture Jev",
    api: "typesafe-system-one", input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768,
  };
  pi.registerProvider("typesafe", {
    apiKey: "fixture-only", baseUrl, models: [model],
  });
  process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
  pi.registerProvider("cloudflare-workers-ai", {
    apiKey: "fixture-only", baseUrl, models: [{ ...model, api: "cloudflare-workers-ai-system-one" }],
  });
  pi.registerProvider("openai", {
    apiKey: "fixture-only", baseUrl, models: [{ ...model, api: "openai-decisions" }],
  });
  pi.registerProvider(createProvider({
    id: "fixture-opaque",
    auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
    models: [{ ...model, provider: "fixture-opaque", baseUrl }],
    classifiers: { "typesafe-system-one": { classify: async (selected, context, options) => {
      assert.equal(Object.hasOwn(context.state, "previous_exchange"), false);
      assert.equal(options.fetch, undefined);
      assert.equal(options.maxRetries, undefined);
      appendFileSync("opaque-classifier-calls.txt", "prompt-only\n");
      return {
        api: selected.api, provider: selected.provider, model: selected.id,
        answers: { tier: { type: "choice", choice: "general", confidence: 1, probabilities: { general: 1 } } },
        stopReason: "stop", timestamp: Date.now(),
      };
    } } },
  }));
}

function pickerProviders(pi) {
  for (const id of ["fixture-class-a", "fixture-class-b"]) {
    pi.registerProvider(createProvider({
      id,
      auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
      models: [{
        type: "classifier", provider: id, id: "fixture-model", name: "fixture-model",
        api: `${id}-api`, baseUrl: "http://127.0.0.1/", input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768,
      }],
      classifiers: {
        [`${id}-api`]: {
          classify: async (model) => {
            appendFileSync("classifier-calls.txt", `${model.provider}/${model.id}\n`);
            return {
              api: model.api, provider: model.provider, model: model.id,
              answers: { tier: { type: "choice", choice: "general", confidence: 1, probabilities: { general: 1 } } },
              stopReason: "stop", timestamp: Date.now(),
            };
          },
        },
      },
    }));
  }
}

export default function (pi) {
  if (process.env.BIFROST_UI_CONTEXT === "1") return contextProviders(pi);
  pickerProviders(pi);
}
