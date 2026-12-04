import { ModelRegistry, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as nodeModule from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { codexHeaderNames, codexWindowIds, decodeCodexAllowanceHeaders } from "../protocols/codex.ts";
import { settledUniqueResponse, type AllowanceCapability } from "./observer.ts";

function packageRejection(): string | undefined {
  if (typeof nodeModule.findPackageJSON !== "function") return "allowance.unsupported_host_package_resolution";
  const owner = import.meta.resolve("@earendil-works/pi-coding-agent");
  const packages = ["pi-coding-agent", "pi-agent-core", "pi-ai"].map((name) => nodeModule.findPackageJSON(`@earendil-works/${name}`, owner));
  if (!packages.every((path) => path && JSON.parse(readFileSync(path, "utf8")).version === "1.4.0")) return "allowance.unsupported_host_packages";
  const coreAI = nodeModule.findPackageJSON("@earendil-works/pi-ai", pathToFileURL(packages[1]!).href);
  if (!coreAI || realpathSync(coreAI) !== realpathSync(packages[2]!)) return "allowance.unsupported_host_packages";
}

const provider = "openai-codex";
const api = "openai-codex-responses";

export const codexAllowance: AllowanceCapability = {
  binding: { provider, expectedWindowIds: codexWindowIds },
  headerNames: codexHeaderNames,
  hostRejection(pi, ctx) {
    // A separately loaded host must not borrow the extension’s package identity.
    if (!(ctx.modelRegistry instanceof ModelRegistry)) return "allowance.unsupported_host_registry";
    const rejection = packageRejection();
    if (rejection) return rejection;
    if (typeof pi.getSettings !== "function") return "allowance.unsupported_host_settings";
    if (pi.getSettings().transport !== "sse") return "allowance.unsupported_host_transport";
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
