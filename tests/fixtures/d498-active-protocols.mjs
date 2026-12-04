// Disposable protocol candidates. Accept only explicit, independently verified windows.
const CODEX_IDS = new Map([[18000, '5h'], [604800, 'weekly']]);

function codexWindow(value, id, now) {
    const { used_percent: used, reset_at: reset } = value;
    const resetsAt = reset * 1000;
    if (!Number.isFinite(used) || used < 0 || used > 100) return;
    if (!Number.isSafeInteger(reset) || !Number.isSafeInteger(resetsAt) || resetsAt <= now || resetsAt > 8.64e15) return;
    return { id, remaining: (100 - used) / 100, resetsAt };
}

export function codexWindows(payload, now) {
    const windows = [], seen = new Set();
    for (const value of [payload?.rate_limit?.primary_window, payload?.rate_limit?.secondary_window]) {
        const id = CODEX_IDS.get(value?.limit_window_seconds);
        if (!id) continue;
        if (seen.has(id)) return [];
        seen.add(id);
        const window = codexWindow(value, id, now);
        if (window) windows.push(window);
    }
    return windows;
}

function count(value) {
    if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return;
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : undefined;
}

/** Weekly intersection only; disagreements stay unknown until real meter evidence exists. */
export function kimiWindow(payload, now) {
    const legacy = payload?.usage, modern = payload?.usages?.limit_7d;
    if (!legacy || !modern) return [];
    const limit = count(legacy.limit), used = count(legacy.used);
    if (limit === undefined || used === undefined || limit <= 0 || used > limit) return [];
    if (legacy.remaining !== undefined && count(legacy.remaining) !== limit - used) return [];
    if (typeof modern.reset_time !== 'string' || typeof legacy.resetTime !== 'string') return [];
    const reset = Date.parse(modern.reset_time), legacyReset = Date.parse(legacy.resetTime);
    if (!Number.isFinite(reset) || reset <= now || reset !== legacyReset) return [];
    if (modern.used_ratio !== used / limit) return [];
    return [{ id: 'weekly', remaining: (limit - used) / limit, resetsAt: reset }];
}
