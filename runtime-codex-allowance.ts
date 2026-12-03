import { ModelRegistry, type ExtensionAPI, type ExtensionContext, type AfterProviderResponseEvent, type ProviderStreamEvent, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import * as nodeModule from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ReportedAllowanceWindow } from "./modules/economics/publication.ts";
import type { BifrostConfig } from "./config.ts";

type Operation = {
  config: BifrostConfig; generation: number; sessionId: string; turnIndex: number;
  sse: boolean; fault: boolean; responses: number; status?: number;
  headers?: Record<string, string>; physical?: string; streamMismatch: boolean;
};
type Observation = { windows: readonly ReportedAllowanceWindow[]; observedAt: number; dispatch: { provider: string; model: string } };
type Result = Observation | { reason: string };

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

function settledIdentity(operation: Operation, event: TurnEndEvent, ctx: ExtensionContext): boolean {
  const message = event.message;
  if (!operation.sse || operation.fault || !successfulCodexMessage(message)) return false;
  if (operation.responses !== 1 || operation.status !== 200 || operation.streamMismatch) return false;
  return operation.physical === JSON.stringify([message.provider, message.model, message.api])
    && ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.id === event.messageEntryId && entry.message === message);
}

function successfulCodexMessage(message: TurnEndEvent["message"]): message is TurnEndEvent["message"] & { role: "assistant" } {
  return message.role === "assistant" && message.stopReason === "stop"
    && message.provider === "openai-codex" && message.api === "openai-codex-responses";
}

function finishOperation(operation: Operation, event: TurnEndEvent, ctx: ExtensionContext): Result {
  const message = event.message;
  if (message.role !== "assistant" || !settledIdentity(operation, event, ctx)) {
    return { reason: operation.fault ? "allowance.observer_fault" : "allowance.attribution_unavailable" };
  }
  const model = ctx.modelRegistry.find(message.provider, message.model);
  if (!model || model.api !== "openai-codex-responses" || model.baseUrl !== "https://chatgpt.com/backend-api"
    || ctx.modelRegistry.getRegisteredProviderConfig(message.provider) || ctx.modelRegistry.getRegisteredNativeProvider(message.provider)) {
    return { reason: "allowance.unsupported_binding" };
  }
  const observedAt = Date.now();
  return { windows: decodeCodexAllowanceHeaders(operation.headers ?? {}, observedAt), observedAt,
    dispatch: { provider: message.provider, model: `${message.provider}/${message.model}` } };
}

/** Session-local native observation only; Economics owns all accepted evidence and ordering. */
export function createCodexAllowanceObserver(pi: ExtensionAPI) {
  let operations = new WeakMap<ExtensionContext["sessionManager"], Operation>();
  return {
    retire() { operations = new WeakMap(); },
    start(ctx: ExtensionContext, turnIndex: number, config: BifrostConfig, generation: number) {
      const operation: Operation = { config, generation, sessionId: "", turnIndex, sse: false, fault: false, responses: 0, streamMismatch: false };
      operations.set(ctx.sessionManager, operation);
      try {
        operation.sessionId = ctx.sessionManager.getSessionId();
        operation.sse = qualifiedHost(ctx.modelRegistry) && typeof pi.getSettings === "function" && pi.getSettings().transport === "sse";
      } catch { operation.fault = true; }
    },
    response(event: AfterProviderResponseEvent, ctx: ExtensionContext) {
      const operation = operations.get(ctx.sessionManager);
      if (!operation) return;
      operation.responses = Math.min(2, operation.responses + 1);
      try {
        operation.status = event.status;
        const headers: Record<string, string> = {};
        for (const slot of ["primary", "secondary"]) for (const field of ["used-percent", "window-minutes", "reset-at"]) {
          const name = `x-codex-${slot}-${field}`, value = event.headers[name];
          if (typeof value === "string" && value.length <= 32) headers[name] = value;
        }
        operation.headers = headers;
      } catch { operation.fault = true; }
    },
    stream(event: ProviderStreamEvent, ctx: ExtensionContext) {
      const operation = operations.get(ctx.sessionManager);
      if (!operation) return;
      try {
        if (![event.provider, event.model, event.api].every((value) => typeof value === "string" && value.length <= 256)) {
          operation.fault = true;
          return;
        }
        const physical = JSON.stringify([event.provider, event.model, event.api]);
        if (operation.physical && operation.physical !== physical) operation.streamMismatch = true;
        operation.physical = physical;
      } catch { operation.fault = true; }
    },
    finish(event: TurnEndEvent, ctx: ExtensionContext, config: BifrostConfig, generation: number): Result | undefined {
      const operation = operations.get(ctx.sessionManager);
      operations.delete(ctx.sessionManager);
      if (!operation) return;
      try {
        if (operation.config !== config || operation.generation !== generation || operation.sessionId !== ctx.sessionManager.getSessionId()
          || event.turnIndex !== operation.turnIndex || ctx.signal?.aborted) return { reason: "allowance.attribution_unavailable" };
        return finishOperation(operation, event, ctx);
      } catch { return { reason: "allowance.observer_fault" }; }
    },
  };
}
