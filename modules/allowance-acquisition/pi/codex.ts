import { ModelRegistry, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as nodeModule from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { codexHeaderNames, codexWindowIds, decodeCodexAllowanceHeaders } from "../protocols/codex.ts";
import { settledUniqueResponse, type AllowanceCapability } from "./observer.ts";

function qualifiedHost(registry: ExtensionContext["modelRegistry"]): boolean {
  // AgentSession constructs this public facade. A separately loaded host must
  // not borrow the extension's pinned package versions as its own identity.
  if (!(registry instanceof ModelRegistry) || typeof nodeModule.findPackageJSON !== "function") return false;
  const owner = import.meta.resolve("@earendil-works/pi-coding-agent");
  const packages = ["pi-coding-agent", "pi-agent-core", "pi-ai"].map((name) => nodeModule.findPackageJSON(`@earendil-works/${name}`, owner));
  if (!packages.every((path) => path && JSON.parse(readFileSync(path, "utf8")).version === "1.4.0")) return false;
  const coreAI = nodeModule.findPackageJSON("@earendil-works/pi-ai", pathToFileURL(packages[1]!).href);
  return !!coreAI && realpathSync(coreAI) === realpathSync(packages[2]!);
}

const provider = "openai-codex";
const api = "openai-codex-responses";

export const codexAllowance: AllowanceCapability = {
  binding: { provider, expectedWindowIds: codexWindowIds },
  headerNames: codexHeaderNames,
  supportsHost(pi, ctx) {
    return qualifiedHost(ctx.modelRegistry) && typeof pi.getSettings === "function" && pi.getSettings().transport === "sse";
  },
  qualify(evidence, event, ctx) {
    const message = event.message;
    if (message.role !== "assistant" || message.provider !== provider || message.api !== api
      || !settledUniqueResponse(evidence, event, ctx, 200)) return "allowance.attribution_unavailable";
    const model = ctx.modelRegistry.find(message.provider, message.model);
    if (!model || model.api !== api || model.baseUrl !== "https://chatgpt.com/backend-api"
      || ctx.modelRegistry.getRegisteredProviderConfig(message.provider) || ctx.modelRegistry.getRegisteredNativeProvider(message.provider)) {
      return "allowance.unsupported_binding";
    }
    return undefined;
  },
  decode: decodeCodexAllowanceHeaders,
};
