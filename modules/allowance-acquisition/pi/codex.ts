import { ModelRegistry, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexHeaderNames, codexWindowIds, decodeCodexAllowanceHeaders } from "../protocols/codex.ts";
import { settledUniqueResponse, type AllowanceCapability } from "./observer.ts";

const provider = "openai-codex";
const api = "openai-codex-responses";

export const codexAllowance: AllowanceCapability = {
  binding: { provider, expectedWindowIds: codexWindowIds },
  headerNames: codexHeaderNames,
  hostRejection(pi, ctx) {
    // Use the executing registry, not package metadata (which may describe a different installation).
    if (!(ctx.modelRegistry instanceof ModelRegistry)) return "allowance.unsupported_host_registry";
    if (typeof pi.getSettings !== "function") return "allowance.unsupported_host_settings";
    if (typeof ctx.modelRegistry.find !== "function"
      || typeof ctx.modelRegistry.getRegisteredProviderConfig !== "function"
      || typeof ctx.modelRegistry.getRegisteredNativeProvider !== "function"
      || typeof ctx.sessionManager?.getBranch !== "function"
      || typeof ctx.sessionManager?.getSessionId !== "function") return "allowance.unsupported_host_capability";
    if (pi.getSettings()?.transport !== "sse") return "allowance.unsupported_host_transport";
    return undefined;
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
