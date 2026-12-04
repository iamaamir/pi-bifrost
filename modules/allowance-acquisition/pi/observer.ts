import type { ExtensionAPI, ExtensionContext, AfterProviderResponseEvent, ProviderStreamEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { RuntimeAllowanceBinding } from "../../economics/contracts.ts";
import { REPORTED_ALLOWANCE_MAX_AGE_MS, type ReportedAllowanceWindow } from "../../economics/publication.ts";

export interface NativeAllowanceEvidence {
  readonly responses: number;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly physical?: string;
  readonly streamMismatch: boolean;
}

/** Private composition contract. Each producer must qualify its own guarantees. */
export interface AllowanceCapability {
  readonly binding: RuntimeAllowanceBinding;
  readonly headerNames: readonly string[];
  supportsHost(pi: ExtensionAPI, ctx: ExtensionContext): boolean;
  qualify(evidence: NativeAllowanceEvidence, event: TurnEndEvent, ctx: ExtensionContext): string | undefined;
  decode(headers: Record<string, string>, observedAt: number): readonly ReportedAllowanceWindow[];
}

type Operation = {
  config: object; generation: number; sessionId: string; turnIndex: number;
  host: Map<AllowanceCapability, "supported" | "unsupported" | "fault">;
  fault: boolean; responses: number; status?: number; receivedAt?: number;
  headers?: Record<string, string>; physical?: string; streamMismatch: boolean;
};
type Observation = {
  binding: RuntimeAllowanceBinding; windows: readonly ReportedAllowanceWindow[];
  observedAt: number; dispatch: { provider: string; model: string };
};
type Result = Observation | { reason: string; provider?: string };

function hostSupport(capability: AllowanceCapability, pi: ExtensionAPI, ctx: ExtensionContext): "supported" | "unsupported" | "fault" {
  try { return capability.supportsHost(pi, ctx) ? "supported" : "unsupported"; }
  catch { return "fault"; }
}

function copyHeaders(headers: Record<string, string>, names: readonly string[]): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const name of names) {
    const value = headers[name];
    if (typeof value === "string" && value.length <= 32) copy[name] = value;
  }
  return copy;
}

/** Only for capabilities with a proved mandatory callback and terminal success. */
export function settledUniqueResponse(evidence: NativeAllowanceEvidence, event: TurnEndEvent, ctx: ExtensionContext, status: number): boolean {
  const message = event.message;
  if (message.role !== "assistant" || message.stopReason !== "stop") return false;
  if (evidence.responses !== 1 || evidence.status !== status || evidence.streamMismatch) return false;
  return evidence.physical === JSON.stringify([message.provider, message.model, message.api])
    && ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.id === event.messageEntryId && entry.message === message);
}

function finishOperation(operation: Operation, event: TurnEndEvent, ctx: ExtensionContext, capabilities: readonly AllowanceCapability[]): Result {
  const message = event.message;
  if (message.role !== "assistant") return { reason: "allowance.attribution_unavailable" };
  const provider = message.provider;
  if (operation.fault) return { reason: "allowance.observer_fault", provider };
  const capability = capabilities.find((item) => item.binding.provider === provider);
  if (!capability) return { reason: "allowance.unsupported_provider", provider };
  const host = operation.host.get(capability);
  if (host === "fault") return { reason: "allowance.observer_fault", provider };
  if (host !== "supported") return { reason: "allowance.unsupported_host", provider };
  try {
    const headers = copyHeaders(operation.headers ?? {}, capability.headerNames);
    const reason = capability.qualify({ ...operation, headers }, event, ctx);
    if (reason) return { reason, provider };
    return settledObservation(capability, headers, operation.receivedAt, { provider, model: `${provider}/${message.model}` });
  } catch { return { reason: "allowance.observer_fault", provider }; }
}

/** Settlement proves ownership, not freshness. Decode at receipt; discard elapsed windows. */
function settledObservation(capability: AllowanceCapability, headers: Record<string, string>, observedAt: number | undefined, dispatch: Observation["dispatch"]): Result {
  const settledAt = Date.now();
  if (observedAt === undefined || settledAt < observedAt || settledAt - observedAt >= REPORTED_ALLOWANCE_MAX_AGE_MS) {
    return { reason: "allowance.sample_expired", provider: dispatch.provider };
  }
  const decoded = capability.decode(headers, observedAt);
  const windows = decoded.filter((window) => window.resetsAt > settledAt);
  if (decoded.length && !windows.length) return { reason: "allowance.sample_expired", provider: dispatch.provider };
  return { binding: capability.binding, windows, observedAt, dispatch };
}

/** Collect once, qualify only the settled producer, and retain no economic snapshot. */
export function createAllowanceObserver(pi: ExtensionAPI, capabilities: readonly AllowanceCapability[]) {
  const providers = new Set(capabilities.map((item) => item.binding.provider));
  if (providers.size !== capabilities.length) throw new Error("Duplicate allowance capability");
  const headerNames = [...new Set(capabilities.flatMap((item) => item.headerNames))];
  let operations = new WeakMap<ExtensionContext["sessionManager"], Operation>();
  return {
    supportsProvider(provider: string): boolean { return providers.has(provider); },
    retire() { operations = new WeakMap(); },
    start(ctx: ExtensionContext, turnIndex: number, config: object, generation: number) {
      const operation: Operation = { config, generation, sessionId: "", turnIndex, host: new Map(), fault: false, responses: 0, streamMismatch: false };
      operations.set(ctx.sessionManager, operation);
      try {
        operation.sessionId = ctx.sessionManager.getSessionId();
        for (const capability of capabilities) operation.host.set(capability, hostSupport(capability, pi, ctx));
      } catch { operation.fault = true; }
    },
    response(event: AfterProviderResponseEvent, ctx: ExtensionContext) {
      const operation = operations.get(ctx.sessionManager);
      if (!operation) return;
      operation.responses = Math.min(2, operation.responses + 1);
      try {
        operation.receivedAt = Date.now();
        operation.status = event.status;
        operation.headers = copyHeaders(event.headers, headerNames);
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
    finish(event: TurnEndEvent, ctx: ExtensionContext, config: object, generation: number): Result | undefined {
      const operation = operations.get(ctx.sessionManager);
      operations.delete(ctx.sessionManager);
      if (!operation) return;
      try {
        if (operation.config !== config || operation.generation !== generation || operation.sessionId !== ctx.sessionManager.getSessionId()
          || event.turnIndex !== operation.turnIndex || ctx.signal?.aborted) return { reason: "allowance.attribution_unavailable" };
        return finishOperation(operation, event, ctx, capabilities);
      } catch { return { reason: "allowance.observer_fault" }; }
    },
  };
}
