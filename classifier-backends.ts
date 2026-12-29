/** Stable configuration identities for classifier backends. */
export const CLASSIFIER_BACKEND_IDS = {
  prompt: "prompt",
  typesafe: "typesafe",
  piNative: "pi-native",
} as const;

export type ClassifierBackend = typeof CLASSIFIER_BACKEND_IDS[keyof typeof CLASSIFIER_BACKEND_IDS];

/** Provider-neutral classifier result retained through policy and UI layers. */
export interface ClassificationJudgment {
  readonly tier: string;
  /** Observed backend identity; configuring/invoking a backend still uses ClassifierBackend. */
  readonly backend: string;
  readonly model?: string;
  readonly confidence?: number;
  readonly probabilities?: Readonly<Record<string, number>>;
}

export type ClassifierOutput = ClassificationJudgment | string;

/** Criterion for one tier: a plain string or a structured description. */
export type TierCriterion = string | {
  readonly what: string;
  readonly notFor?: string;
  readonly examples?: readonly string[];
};

/** One classification request. The caller pre-bounds `prompt`. */
export interface ClassifierRequest {
  readonly prompt: string;
  readonly tiers: readonly string[];
  readonly criteria: Readonly<Record<string, TierCriterion>>;
  readonly purpose?: "routing" | "diagnostic-prompt" | "diagnostic-context";
  readonly requestId?: string;
}

/** Transport contract for direct classifier backends (typesafe, pi-native). */
export type ClassifierTransport = (
  request: ClassifierRequest,
  signal?: AbortSignal,
) => Promise<ClassificationJudgment | undefined>;

export const TYPE_SAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";

/** Pinned TypeSafe System One models accepted by the direct `typesafe` backend.
 * Aliases such as `jev-latest` are deliberately excluded: TypeSafe returns the
 * resolved versioned id in the response, so an alias can never satisfy the
 * strict request/response model equality check. Alias users should use the
 * `pi-native` backend. */
export const TYPE_SAFE_MODELS = ["jev-1.13.0", "jev-1.16.0"] as const;
export type TypeSafeModel = typeof TYPE_SAFE_MODELS[number];

/** Default pinned model for the direct backend. Kept at 1.13.0 until a newer
 * pinned version is qualified; 1.16.0 is the long-term-support (LTSafe) model. */
export const TYPE_SAFE_MODEL: TypeSafeModel = "jev-1.13.0";

export function isTypeSafeModel(value: unknown): value is TypeSafeModel {
  return typeof value === "string" && (TYPE_SAFE_MODELS as readonly string[]).includes(value);
}
export const TYPE_SAFE_CREDENTIAL_KEY = CLASSIFIER_BACKEND_IDS.typesafe;
export const TYPE_SAFE_API_KEY_ENV = "TYPESAFE_API_KEY";

export function isClassifierBackend(value: unknown): value is ClassifierBackend {
  return value === CLASSIFIER_BACKEND_IDS.prompt
    || value === CLASSIFIER_BACKEND_IDS.typesafe
    || value === CLASSIFIER_BACKEND_IDS.piNative;
}
