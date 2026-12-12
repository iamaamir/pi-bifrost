const MAX_BODY_BYTES = 64 * 1024;

export type UsageReadTrace = (event: string, fields: Record<string, unknown>) => void;

export type UsageReadResult<T = unknown> =
  | { readonly kind: "ok"; readonly payload: T; readonly receivedAt: number }
  | { readonly kind: "denied" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "throttled"; readonly retryAfterMs?: number }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable" };

function retryAfter(value: string | null, now: number): number | undefined {
  if (value === null || value.length > 128) return;
  if (/^\d{1,10}$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function trustedUrl(endpoint: string, origin: string): URL | undefined {
  try {
    const url = new URL(endpoint);
    const base = new URL(origin);
    if (url.origin !== base.origin || url.username || url.password || url.hash || !["https:", "http:"].includes(url.protocol)) return;
    if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
    return url;
  } catch { return; }
}

async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error("missing response body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw new Error("response too large");
      chunks.push(value);
    }
    signal.throwIfAborted();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } finally {
    try { await reader.cancel(); } catch { /* Response is already complete or aborted. */ }
    reader.releaseLock();
  }
}

function responseStatus(response: Response, now: number): UsageReadResult | undefined {
  if (response.status === 401 || response.status === 403) return { kind: "denied" };
  if (response.status === 429) {
    const delay = retryAfter(response.headers.get("retry-after"), now);
    return { kind: "throttled", ...(delay === undefined ? {} : { retryAfterMs: delay }) };
  }
  return response.ok ? undefined : { kind: "unavailable" };
}

async function cancelBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* Retain the classified HTTP status. */ }
}

function bodyFailure(signal: AbortSignal): UsageReadResult {
  return { kind: signal.aborted ? "unavailable" : "invalid" };
}

/** One read-only GET. Caller owns deadline, cancellation and credential resolution. */
function notify(trace: UsageReadTrace | undefined, event: string, fields: Record<string, unknown> = {}): void {
  try { trace?.(event, fields); } catch { /* Diagnostics must not change acquisition. */ }
}

async function decodeResponse(response: Response, signal: AbortSignal, trace: UsageReadTrace | undefined, receivedAt: number): Promise<UsageReadResult> {
  try {
    const payload = await readBody(response, signal);
    notify(trace, "http_response_body_decoded");
    return { kind: "ok", payload, receivedAt };
  } catch {
    const kind = signal.aborted ? "unavailable" : "invalid";
    notify(trace, "http_response_body_rejected", { kind, reason: signal.aborted ? "cancelled" : "invalid_or_oversized" });
    return { kind };
  }
}

async function performUsageRequest(url: URL, headers: HeadersInit, signal: AbortSignal, trace?: UsageReadTrace): Promise<UsageReadResult> {
  let response: Response;
  try {
    response = await fetch(url, { method: "GET", headers, redirect: "error", signal });
  } catch {
    notify(trace, "http_transport_failed", { reason: signal.aborted ? "cancelled" : "network_or_redirect" });
    return { kind: "unavailable" };
  }
  const receivedAt = Date.now();
  notify(trace, "http_response_received", { status: response.status, ok: response.ok });
  const status = responseStatus(response, receivedAt);
  if (status) {
    await cancelBody(response);
    notify(trace, "http_response_classified", { kind: status.kind });
    return status;
  }
  return decodeResponse(response, signal, trace, receivedAt);
}

export async function readUsage(
  endpoint: string,
  origin: string,
  headers: HeadersInit,
  signal: AbortSignal,
  trace?: UsageReadTrace,
): Promise<UsageReadResult> {
  const url = trustedUrl(endpoint, origin);
  if (!url) {
    notify(trace, "http_request_rejected", { reason: "untrusted_endpoint" });
    return { kind: "unavailable" };
  }
  if (signal.aborted) {
    notify(trace, "http_request_cancelled", { stage: "before_fetch" });
    return { kind: "unavailable" };
  }
  return performUsageRequest(url, headers, signal, trace);
}
