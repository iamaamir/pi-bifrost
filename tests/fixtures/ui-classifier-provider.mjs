import { appendFileSync } from "node:fs";
import { createProvider } from "@earendil-works/pi-ai";

export default function (pi) {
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
