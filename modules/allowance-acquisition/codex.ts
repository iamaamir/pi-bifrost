import { ModelRegistry, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as nodeModule from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ReportedAllowanceWindow } from "../economics/publication.ts";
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

/** Default-family provider advice only; never infer a model/account or named meter. */
export function decodeCodexAllowanceHeaders(headers: Record<string, string>, observedAt: number): readonly ReportedAllowanceWindow[] {
  const primary = headers["x-codex-primary-window-minutes"], secondary = headers["x-codex-secondary-window-minutes"];
  if (primary === secondary && (primary === "300" || primary === "10080")) return [];
  const windows: ReportedAllowanceWindow[] = [];
  for (const slot of ["primary", "secondary"]) {
    const window = decodeWindow(headers, slot, observedAt);
    if (window) windows.push(window);
  }
  return windows;
}

function remainingRatio(used: string | undefined): number | undefined {
  if (typeof used !== "string" || !/^(?:0|[1-9]\d?|100)(?:\.\d{1,6})?$/.test(used)) return;
  const [whole, fraction = ""] = used.split(".");
  const scale = 10 ** fraction.length;
  const scaled = Number(whole) * scale + Number(fraction);
  return scaled > 100 * scale ? undefined : (100 * scale - scaled) / (100 * scale);
}

function resetDeadline(reset: string | undefined, observedAt: number): number | undefined {
  if (typeof reset !== "string" || !/^[1-9]\d{0,12}$/.test(reset)) return;
  const deadline = Number(reset) * 1000;
  return Number.isSafeInteger(deadline) && deadline <= 8.64e15 && deadline > observedAt ? deadline : undefined;
}

function decodeWindow(headers: Record<string, string>, slot: string, observedAt: number): ReportedAllowanceWindow | undefined {
  const prefix = `x-codex-${slot}`;
  const remaining = remainingRatio(headers[`${prefix}-used-percent`]);
  const resetsAt = resetDeadline(headers[`${prefix}-reset-at`], observedAt);
  const duration = headers[`${prefix}-window-minutes`];
  const id = duration === "300" ? "5h" : duration === "10080" ? "weekly" : undefined;
  return remaining !== undefined && resetsAt !== undefined && id ? { id, remaining, resetsAt } : undefined;
}

const provider = "openai-codex";
const api = "openai-codex-responses";

export const codexAllowance: AllowanceCapability = {
  binding: { provider, expectedWindowIds: ["5h", "weekly"] },
  headerNames: ["primary", "secondary"].flatMap((slot) =>
    ["used-percent", "window-minutes", "reset-at"].map((field) => `x-codex-${slot}-${field}`)),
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
