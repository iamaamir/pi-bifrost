import { dispatchTrialPolicy, type DispatchIntent } from "./virtual-routing.ts";
import { runtimeAllowanceEvidence, type FailureObservation } from "./failure-observations.ts";

interface AssistantOutcome {
  role?: unknown;
  provider?: unknown;
  model?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
}

function outcomeModelKey(message: AssistantOutcome): string | undefined {
  if (typeof message.provider !== "string" || typeof message.model !== "string") return undefined;
  return `${message.provider}/${message.model}`;
}

/** Tracks one Bifrost-routed agent run across Pi's internal retries. */
export interface RuntimeFailure {
  model: string;
  outcome: "success" | "failure" | "abandoned";
  reason?: string;
  failureObservation?: FailureObservation;
  allowanceEvidence?: FailureObservation;
}

function runtimeFailureOutcome(
  model: string,
  last: AssistantOutcome,
  classifyFailure?: (model: string, message: AssistantOutcome) => FailureObservation | undefined,
): RuntimeFailure {
  let failureObservation: FailureObservation | undefined;
  try {
    const candidate = classifyFailure?.(model, last);
    if (candidate?.modelKey === model
      && (candidate.category === "allowance_exhausted" || candidate.category === "billing_denied")
      && candidate.source === "runtime" && candidate.scope.kind === "model"
      && candidate.scope.modelKey === model) failureObservation = candidate;
  } catch { /* failure classification cannot change host settlement */ }
  const allowanceEvidence = runtimeAllowanceEvidence(failureObservation, {
    modelKey: model, attribution: "legacy-terminal", now: Date.now(),
  });
  return {
    model,
    outcome: "failure",
    reason: "provider request failed",
    ...(failureObservation ? { failureObservation } : {}),
    ...(allowanceEvidence ? { allowanceEvidence } : {}),
  };
}

const SUCCESS_STOP_REASONS = new Set(["stop", "length", "toolUse"]);

/** Result of a half-open trial claim attempt. */
export interface TrialClaim {
  allowed: boolean;
  claimed: boolean;
}

/**
 * Per-request dispatch ownership. A dispatch releases only the trial claim and
 * ledger entry it recorded itself — onDispatchFailed can never steal another
 * dispatch's bookkeeping for the same model.
 */
export interface DispatchOwnershipDeps {
  claimTrial: (modelKey: string) => TrialClaim;
  abandonTrial: (modelKey: string) => void;
  begin: (modelKey: string) => void;
  release: (modelKey: string) => void;
}

export function createDispatchOwnership(deps: DispatchOwnershipDeps) {
  let ownedTrialKey: string | undefined;
  let begunKey: string | undefined;
  return {
    claim(modelKey: string, intent: DispatchIntent, onTrial?: (claim: TrialClaim) => void): TrialClaim {
      const trial = deps.claimTrial(modelKey);
      onTrial?.(trial);
      if (trial.claimed) ownedTrialKey = modelKey;
      // Sticky/degrade are documented continuity exceptions; only an explicit
      // selection is fail-closed on trial contention.
      if (!trial.allowed && dispatchTrialPolicy(intent) === "fail-closed") {
        throw new Error(`Bifrost: half-open trial unavailable for ${modelKey}`);
      }
      deps.begin(modelKey);
      begunKey = modelKey;
      return trial;
    },
    fail(modelKey: string): void {
      if (begunKey === modelKey) {
        deps.release(modelKey);
        begunKey = undefined;
      }
      if (ownedTrialKey === modelKey) {
        deps.abandonTrial(modelKey);
        ownedTrialKey = undefined;
      }
    },
  };
}

function lastAssistantOutcome(
  messages: readonly AssistantOutcome[],
  model: string,
): AssistantOutcome | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === "assistant" && outcomeModelKey(message) === model) {
      return message;
    }
  }
  return undefined;
}

/**
 * Ledger of models dispatched within one agent run. One run can dispatch
 * several models (queued user turns drain before one agent_settled), so a
 * single slot would lose ownership of earlier claimed half-open trials and
 * wedge them. Every dispatched model settles individually.
 */
export class RuntimeReliabilityTracker {
  private pending = new Map<string, RuntimeFailure>();

  begin(selectedModel: string): void {
    // A newer dispatch must not inherit an earlier success if it later settles
    // without a matching assistant response. Same-model dispatch IDs remain a
    // separate ledger concern; this model-keyed tracker fails conservatively.
    this.pending.set(selectedModel, { model: selectedModel, outcome: "abandoned" });
  }

  /** Drop one dispatch (e.g. dispatch bookkeeping failed before the request). */
  release(selectedModel: string): void {
    this.pending.delete(selectedModel);
  }

  observe(
    messages: readonly AssistantOutcome[],
    classifyFailure?: (model: string, message: AssistantOutcome) => FailureObservation | undefined,
  ): void {
    for (const model of this.pending.keys()) {
      const last = lastAssistantOutcome(messages, model);
      if (!last) continue;
      if (last.stopReason === "error") {
        this.pending.set(model, runtimeFailureOutcome(model, last, classifyFailure));
      } else if (typeof last.stopReason === "string" && SUCCESS_STOP_REASONS.has(last.stopReason)) {
        this.pending.set(model, { model, outcome: "success" });
      } else {
        this.pending.set(model, { model, outcome: "abandoned" });
      }
    }
  }

  failureFor(model: string): RuntimeFailure | undefined {
    const pending = this.pending.get(model);
    return pending?.outcome === "failure" ? pending : undefined;
  }

  /** Returns each tracked model with explicit success, failure, or abandonment. */
  settle(): RuntimeFailure[] {
    const settled = [...this.pending.values()];
    this.pending.clear();
    return settled;
  }
}

/** Local display only; stored timestamps remain unchanged. */
function cooldownDisplay(until: number, now: number): string {
  const end = new Date(until);
  const today = new Date(now);
  const time = end.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  const date = end.toDateString() === today.toDateString() ? "" : end.toLocaleDateString("en-GB", {
    day: "numeric", month: "short", ...(end.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  }) + ", ";
  const minutes = Math.ceil((until - now) / 60_000);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  const duration = [
    hours > 0 ? `${hours} hr` : "",
    remainder > 0 ? `${remainder} min` : "",
  ].filter(Boolean).join(" ");
  return `${date}${time} (in ${duration})`;
}

/** Report Bifrost's confirmed pause, never a predicted provider allowance reset. */
export function allowancePauseNotice(model: string, providerScoped: boolean, openUntil: number | undefined, now: number): string {
  if (openUntil === undefined || !Number.isSafeInteger(openUntil) || openUntil <= now || openUntil > 8.64e15) {
    return `Bifrost: ${model} returned a billing or usage limit; no active cooldown was confirmed.`;
  }
  const scope = providerScoped ? `provider ${model.slice(0, model.indexOf("/"))}` : model;
  return `Bifrost: ${model} returned a billing or usage limit.\n${scope} paused until ${cooldownDisplay(openUntil, now)}.\nBifrost cooldown; provider reset time not confirmed.`;
}

/** Only admission facts created by Bifrost may appear in a user notice. */
export class ProviderAdmissionBlocked extends Error {}

export function providerAdmissionParts(provider: string, error: unknown): { outcome: string; action: string } {
  return {
    outcome: error instanceof ProviderAdmissionBlocked
      ? error.message.replace(/; (?:no request was sent|the request was not sent)\.?$/i, ".")
      : `Bifrost: provider ${provider} admission could not be confirmed; the turn was not sent.`,
    action: "Run /bifrost inspect.",
  };
}

export function providerAdmissionNotice(provider: string, error: unknown): string {
  const reason = error instanceof ProviderAdmissionBlocked
    ? error.message
    : `Bifrost: provider ${provider} admission could not be confirmed; the turn was not sent.`;
  return `${reason} Run /bifrost inspect.`;
}

/** Describe only a block already established by the caller. */
export function providerBlockState(view: { readonly openUntil?: number }): string {
  return view.openUntil !== undefined ? "is paused" : "has an active recovery trial";
}
