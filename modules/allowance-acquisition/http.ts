const MAX_BODY_BYTES = 64 * 1024;

export type UsageReadResult =
  | { readonly kind: "ok"; readonly payload: unknown; readonly receivedAt: number }
  | { readonly kind: "denied" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "throttled"; readonly retryAfterMs?: number }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable" };

function retryAfter(value: string | null, now: number): number | undefined {
  if (!value || value.length > 128) return;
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

/** One read-only GET. Caller owns deadline, cancellation and credential resolution. */
export async function readUsage(endpoint: string, origin: string, headers: HeadersInit, signal: AbortSignal): Promise<UsageReadResult> {
  const url = trustedUrl(endpoint, origin);
  if (!url || signal.aborted) return { kind: "unavailable" };
  try {
    const response = await fetch(url, { method: "GET", headers, redirect: "error", signal });
    const receivedAt = Date.now();
    const status = responseStatus(response, receivedAt);
    if (status) {
      await cancelBody(response);
      return status;
    }
    try { return { kind: "ok", payload: await readBody(response, signal), receivedAt }; }
    catch { return { kind: signal.aborted ? "unavailable" : "invalid" }; }
  } catch { return { kind: "unavailable" }; }
}
