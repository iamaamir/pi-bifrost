import type { UsageReadResult } from "./http.ts";

/** Timer substitutes need not expose Node's event-loop reference control. */
function unrefTimer(timer: { unref?: () => unknown }): void { timer.unref?.(); }

const MAX_PROVIDERS = 16;
const MAX_ACTIVE = 2;
const DEADLINE_MS = 15_000;
const MIN_ATTEMPT_MS = 30_000;
const MAX_BACKOFF_MS = 120_000;

type ProviderState = { nextAt: number; failures: number; slot?: Slot | undefined };
type Slot = { controller: AbortController; startedAt: number; retired: boolean; completed: boolean; timer: ReturnType<typeof setTimeout> };
type Read<T> = (signal: AbortSignal) => Promise<UsageReadResult<T>>;
type Commit<T> = (result: UsageReadResult<T>) => void;

function delayAfter(state: ProviderState, result: UsageReadResult): number {
  if (result.kind === "ok") {
    state.failures = 0;
    return MIN_ATTEMPT_MS;
  }
  state.failures = Math.min(3, state.failures + 1);
  const backoff = Math.min(MAX_BACKOFF_MS, MIN_ATTEMPT_MS * 2 ** (state.failures - 1));
  if (result.kind === "denied") return MAX_BACKOFF_MS;
  return Math.max(backoff, result.kind === "throttled" ? result.retryAfterMs ?? 0 : 0);
}

function retireState(state: ProviderState): void {
  // Evidence retirement does not revoke a provider's failure/retry restriction.
  if (state.failures === 0) state.nextAt = -Infinity;
  if (!state.slot) return;
  state.slot.retired = true;
  clearTimeout(state.slot.timer);
  state.slot.controller.abort();
}

/** One demand-driven owner for bounded provider I/O; no polling or internal retry. */
export function createAllowanceRefresh<T = unknown>(now: () => number = () => performance.now(), providers: readonly string[]) {
  const states = new Map<string, ProviderState>(providers.map((provider) => [provider, { nextAt: -Infinity, failures: 0 }]));
  if (states.size !== providers.length || states.size > MAX_PROVIDERS || providers.some((provider) => !provider)) {
    throw new Error("Invalid allowance provider inventory");
  }
  let active = 0;

  function commit(state: ProviderState, slot: Slot, result: UsageReadResult<T>, publish: Commit<T>): boolean {
    if (slot.retired || slot.completed) return false;
    slot.completed = true;
    state.nextAt = now() + delayAfter(state, result);
    try { publish(result); } catch { return false; }
    return result.kind === "ok";
  }

  function expire(state: ProviderState, slot: Slot, publish: Commit<T>): void {
    slot.controller.abort();
    commit(state, slot, { kind: "unavailable" }, publish);
  }

  async function settle(state: ProviderState, slot: Slot, read: Read<T>, publish: Commit<T>): Promise<boolean> {
    try {
      const result = await read(slot.controller.signal);
      const elapsed = now() - slot.startedAt;
      if (elapsed < 0 || elapsed >= DEADLINE_MS) {
        expire(state, slot, publish);
        return false;
      }
      return commit(state, slot, result, publish);
    } catch {
      return commit(state, slot, { kind: "unavailable" }, publish);
    } finally {
      clearTimeout(slot.timer);
      if (state.slot === slot) state.slot = undefined;
      active--;
    }
  }

  function demand(provider: string, needed: boolean, read: Read<T>, publish: Commit<T>): Promise<boolean> | undefined {
    const state = states.get(provider);
    if (!state || !needed || state.slot || active >= MAX_ACTIVE || now() < state.nextAt) return;
    const slot: Slot = { controller: new AbortController(), startedAt: now(), retired: false, completed: false,
      timer: setTimeout(() => expire(state, slot, publish), DEADLINE_MS) };
    unrefTimer(slot.timer);
    state.slot = slot;
    active++;
    return settle(state, slot, read, publish);
  }

  function retire(provider?: string): void {
    for (const [id, state] of states) {
      if (provider !== undefined && id !== provider) continue;
      retireState(state);
    }
  }

  return { demand, retire, get active() { return active; } };
}
