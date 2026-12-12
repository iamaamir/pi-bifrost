import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReportedAllowanceWindow } from "../../economics/publication.ts";
import { decodeCodexUsage, codexWindowIds } from "../protocols/codex.ts";
import { decodeKimiUsage, kimiWindowIds } from "../protocols/kimi.ts";

export interface UsageProvider {
  readonly provider: string;
  readonly api: string;
  readonly origin: string;
  readonly modelBaseUrl: string;
  readonly endpoint: string;
  readonly windowIds: readonly string[];
  requestHeaders(apiKey: string): Record<string, string> | undefined;
  decode(payload: unknown, observedAt: number, apiKey?: string): readonly ReportedAllowanceWindow[] | "denied";
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeTokenPayload(encoded: string): Record<string, unknown> | undefined {
  if (encoded.length > 4096) return;
  try {
    const payload: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return record(payload) ? payload : undefined;
  } catch { return; }
}

function codexAccount(apiKey: string): string | undefined {
  const parts = apiKey.split(".");
  const encoded = parts[1];
  if (parts.length !== 3 || encoded === undefined) return;
  const payload = decodeTokenPayload(encoded);
  if (!payload) return;
  const auth = payload["https://api.openai.com/auth"];
  if (!record(auth)) return;
  const account = auth["chatgpt_account_id"];
  return typeof account === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(account) ? account : undefined;
}

function decodeCodex(payload: unknown, observedAt: number, apiKey?: string): readonly ReportedAllowanceWindow[] | "denied" {
  const account = apiKey === undefined ? undefined : codexAccount(apiKey);
  if (account === undefined) return "denied";
  if (record(payload) && typeof payload["account_id"] === "string" && payload["account_id"] !== account) return "denied";
  return decodeCodexUsage(payload, observedAt, account);
}

export const usageProviders: readonly UsageProvider[] = Object.freeze([
  {
    provider: "openai-codex",
    api: "openai-codex-responses",
    origin: "https://chatgpt.com",
    modelBaseUrl: "https://chatgpt.com/backend-api",
    endpoint: "https://chatgpt.com/backend-api/wham/usage",
    windowIds: codexWindowIds,
    requestHeaders(apiKey) {
      const account = codexAccount(apiKey);
      return account !== undefined ? { authorization: `Bearer ${apiKey}`, "chatgpt-account-id": account } : undefined;
    },
    decode: decodeCodex,
  },
  {
    provider: "kimi-coding",
    api: "openai-completions",
    origin: "https://api.kimi.com",
    modelBaseUrl: "https://api.kimi.com/coding/v1",
    endpoint: "https://api.kimi.com/coding/v1/usages",
    windowIds: kimiWindowIds,
    requestHeaders: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
    decode: decodeKimiUsage,
  },
]);

type BindingResult =
  | { readonly kind: "ok"; readonly provider: UsageProvider; readonly apiKey: string }
  | { readonly kind: "unsupported"; readonly reason: string; readonly modelId?: string }
  | { readonly kind: "denied"; readonly reason: string; readonly modelId?: string }
  | { readonly kind: "unavailable" };

function configuredModelId(provider: string, candidate: string): string | undefined {
  if (candidate.length > 512) return;
  const separator = candidate.indexOf("/");
  if (separator <= 0 || candidate.slice(0, separator) !== provider) return;
  return candidate.slice(separator + 1) || undefined;
}

export function configuredModelIds(provider: string, pools: readonly (readonly string[])[]): readonly string[] {
  const ids = new Set<string>();
  for (const pool of pools) {
    for (const candidate of pool) {
      if (typeof candidate !== "string") continue;
      const id = configuredModelId(provider, candidate);
      if (id !== undefined) ids.add(id);
    }
  }
  return ids.size <= 64 ? [...ids] : [];
}

function resolveSupportedModel(ctx: ExtensionContext, provider: UsageProvider, id: string) {
  const model = ctx.modelRegistry.find(provider.provider, id);
  if (!model) return { kind: "unsupported", reason: "model_missing_from_registry" } as const;
  if (model.api !== provider.api) return { kind: "unsupported", reason: "model_api_mismatch" } as const;
  if (model.baseUrl !== provider.modelBaseUrl) return { kind: "unsupported", reason: "model_origin_mismatch" } as const;
  if (ctx.modelRegistry.getRegisteredProviderConfig(provider.provider)
    || ctx.modelRegistry.getRegisteredNativeProvider(provider.provider)) return { kind: "unsupported", reason: "provider_override_present" } as const;
  return { kind: "supported", model } as const;
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted; }

async function modelApiKey(ctx: ExtensionContext, provider: UsageProvider, id: string, signal: AbortSignal): Promise<BindingResult> {
  if (signal.aborted) return { kind: "unavailable" };
  const supported = resolveSupportedModel(ctx, provider, id);
  if (supported.kind === "unsupported") return { kind: "unsupported", reason: supported.reason, modelId: id };
  const { model } = supported;
  // The registry lookup accepts no abort signal; keep its slot until it settles, then stop.
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (isAborted(signal)) return { kind: "unavailable" };
  if (!auth.ok || typeof auth.apiKey !== "string" || auth.apiKey.length === 0 || auth.apiKey.length > 8192) {
    return { kind: "denied", reason: "credential_unavailable", modelId: id };
  }
  if (auth.baseUrl !== undefined && auth.baseUrl !== model.baseUrl) {
    return { kind: "unsupported", reason: "credential_origin_mismatch", modelId: id };
  }
  return { kind: "ok", provider, apiKey: auth.apiKey };
}

/** Resolve every configured physical candidate; ambiguity fails closed. */
export async function resolveUsageBinding(ctx: ExtensionContext, provider: UsageProvider, modelIds: readonly string[], signal: AbortSignal): Promise<BindingResult> {
  if (!modelIds.length || modelIds.length > 64) return { kind: "unsupported", reason: "model_inventory_invalid" };
  let apiKey: string | undefined;
  for (const id of modelIds) {
    const auth = await modelApiKey(ctx, provider, id, signal);
    if (auth.kind !== "ok") return auth;
    if (apiKey !== undefined && auth.apiKey !== apiKey) return { kind: "unsupported", reason: "mixed_credentials", modelId: id };
    apiKey = auth.apiKey;
  }
  if (apiKey === undefined || apiKey.length === 0 || !provider.requestHeaders(apiKey)) return { kind: "unsupported", reason: "credential_binding_invalid" };
  return { kind: "ok", provider, apiKey };
}
