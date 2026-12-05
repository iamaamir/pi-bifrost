// Disposable D498 candidate. No production registration or live credentials.
const MAX_BODY_BYTES = 64 * 1024;

function boundUrl(endpoint, baseUrl) {
    const url = new URL(endpoint), base = new URL(baseUrl);
    if (url.origin !== base.origin || url.username || url.password || url.hash ||
        !['http:', 'https:'].includes(url.protocol)) throw Error('unsupported origin');
    return url;
}

function retryDelay(value, now) {
    if (!value) return undefined;
    if (/^\d+$/.test(value)) {
        const delay = Number(value) * 1000;
        return Number.isSafeInteger(delay) ? delay : Infinity;
    }
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function readJson(body, signal) {
    const reader = body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_BODY_BYTES) throw Error('body bound');
            chunks.push(value);
        }
        signal.throwIfAborted();
        return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } finally {
        try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
}

function failure(response, now) {
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    if (response.status === 429) return { kind: 'throttled', retryAfterMs: retryDelay(response.headers.get('retry-after'), now) };
    return { kind: 'unavailable' };
}

/** The caller owns a single end-to-end deadline, including auth and body read. */
export async function readUsage(endpoint, baseUrl, headers, signal) {
    try {
        const url = boundUrl(endpoint, baseUrl);
        signal.throwIfAborted();
        const response = await fetch(url, { method: 'GET', headers, redirect: 'error', signal });
        const observedAt = Date.now();
        if (!response.ok || !response.body) {
            const result = failure(response, observedAt);
            try { await response.body?.cancel(); } catch { /* Retain known HTTP status. */ }
            return result;
        }
        try {
            const payload = await readJson(response.body, signal);
            return { kind: 'ok', payload, observedAt };
        } catch {
            return { kind: signal.aborted ? 'unavailable' : 'invalid' };
        }
    } catch {
        return { kind: 'unavailable' };
    }
}
