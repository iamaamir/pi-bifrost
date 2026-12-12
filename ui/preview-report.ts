import type {
  ClassificationResult,
  ClassificationSource,
  ClassifierAttemptSummary,
  RouteDecisionSummary,
} from "../classification-pipeline.ts";
import { formatDiagnosticTimestamp } from "./format.ts";

// ── Preview report ─────────────────────────────────────────

/**
 * The display projection the preview report reads. Structurally a subset of
 * the adapter's tier display, declared here so presentation stays independent
 * of the command adapter.
 */
export type PreviewTierDisplay = {
  readonly strategy: string;
  readonly selectedTier?: string;
  readonly fallbackReason?: string;
  readonly requestedCandidateLines: string[];
  readonly fallbackCandidateLines: string[];
  readonly signInNote?: string;
  readonly defaultTier?: string;
  readonly selected?: string;
  readonly explicitBoundary?: true;
  readonly attemptedTiers?: Array<{
    readonly tier: string;
    readonly strategy: string;
    readonly candidates: string[];
  }>;
};

/**
 * Machine-readable shape of one `/bifrost preview` decision. Every field is a
 * primitive so the report survives `JSON.stringify` on a single line. Optional
 * keys are omitted rather than set to null, so a consumer can test for the
 * absence of a backend, model, confidence, or fallback reason.
 *
 * `ok` discriminates the outcome: `true` carries a routing decision, `false`
 * carries the reason no decision was made. Both halves keep `prompt`, so a
 * caller can always say which prompt it asked about. `--json` emits exactly one
 * of these lines on every path, so a consumer never has to infer the outcome
 * from a missing line.
 *
 * `selected` and `selectedTier` are omitted when nothing resolved. A `"none"`
 * string would be ambiguous: it is also a legal tier name, so it could mean
 * "nothing selected" or "selected inside a tier named none". The text view
 * substitutes the `"none"` placeholder itself, so the rendered output is
 * unchanged.
 *
 * This is a projection of what `resolveTierDisplay` already computes. It carries
 * no stage timings or structured candidate records. The opt-in `--trace` path
 * uses the separate RouteDecisionSummary type (ADR 0007).
 */
export type BifrostPreviewReport = BifrostPreviewSuccess | BifrostPreviewFailure;

/** A routing decision was made for the prompt. */
export type BifrostPreviewSuccess = {
  readonly ok: true;
  readonly prompt: string;
  readonly source: ClassificationSource | "fallback";
  readonly backend?: string;
  readonly model?: string;
  readonly confidence?: number;
  readonly classifierAttempt?: ClassifierAttemptSummary;
  readonly tier: string;
  readonly strategy: string;
  readonly selectedTier?: string;
  readonly fallbackReason?: string;
  readonly requestedCandidates: string[];
  readonly fallbackCandidates: string[];
  /** Present when the sign-in check is configured but unresolved in this session. */
  readonly signInNote?: string;
  readonly defaultTier?: string;
  readonly selected?: string;
  readonly fallbackBoundary?: "explicit";
  readonly attemptedTiers?: Array<{
    readonly tier: string;
    readonly strategy: string;
    readonly candidates: string[];
  }>;
};

/** No routing decision was made, so no accepted routing decision is reported. Diagnostic classifier-attempt detail may still be present for unclassified outcomes. */
export type BifrostPreviewFailure = {
  readonly ok: false;
  readonly prompt: string;
  readonly error: "usage" | "unclassified" | "config_invalid";
  readonly classifierAttempt?: ClassifierAttemptSummary;
};

/** Marker prefix for machine-readable command output, so a caller can find the line without guessing. */
export const BIFROST_JSON_PREFIX = "[bifrost-json] ";

const PREVIEW_NONE = "none";

export type PreviewFlags = { prompt: string; json: boolean; trace?: true; offline?: true };

type SeenPreviewFlags = { json: boolean; trace: boolean; offline: boolean };

/** The leading supported flag, if the text starts with one. */
function leadingPreviewFlag(rest: string): "--json" | "--trace" | "--offline" | undefined {
  const flag = /^(--json|--trace|--offline)(?=\s|$)/.exec(rest)?.[1];
  return flag === "--json" || flag === "--trace" || flag === "--offline" ? flag : undefined;
}

/** Consume one leading preview flag, if any. A duplicate flag is not consumed. */
function consumePreviewFlag(
  rest: string,
  seen: SeenPreviewFlags,
): { flag: string; next: string } | undefined {
  const flag = leadingPreviewFlag(rest);
  if (flag === undefined) return undefined;
  if (flag === "--json" ? seen.json : flag === "--trace" ? seen.trace : seen.offline) return undefined;
  return { flag, next: rest.slice(flag.length).trimStart() };
}

/**
 * Split leading preview flags from the prompt. Each supported flag is consumed
 * at most once; a duplicate flag remains prompt text for compatibility.
 *
 * Precondition: `args` is the full argument string including the subcommand
 * word, and `sub` is that word. `sub` is a parameter rather than a hardcoded
 * slice so the precondition is visible at every call site and the truncation can
 * never exceed what the caller actually passed. `args` is sliced by
 * `sub.length`, so a caller that claims a prefix the args do not have silently
 * loses that many leading characters; pass the real subcommand, or pass `""` to
 * parse a bare prompt with nothing removed.
 */
export function parsePreviewArgs(args: string, sub: string): PreviewFlags {
  let rest = args.slice(sub.length).trim();
  const seen = { json: false, trace: false, offline: false };
  for (;;) {
    const consumed = consumePreviewFlag(rest, seen);
    if (!consumed) break;
    seen.json ||= consumed.flag === "--json";
    seen.trace ||= consumed.flag === "--trace";
    seen.offline ||= consumed.flag === "--offline";
    rest = consumed.next;
  }
  const parsed = { prompt: rest.trim(), json: seen.json };
  return {
    ...parsed,
    ...(seen.trace ? { trace: true as const } : {}),
    ...(seen.offline ? { offline: true as const } : {}),
  };
}

/** Build the failure half of the report. Pure: no classification, no display, no side effects. */
export function buildPreviewFailure(
  prompt: string,
  error: BifrostPreviewFailure["error"],
  classifierAttempt?: ClassifierAttemptSummary,
): BifrostPreviewFailure {
  return { ok: false, prompt, error, ...(classifierAttempt ? { classifierAttempt } : {}) };
}

/** The accepted judgment fields, when the classification carried one. */
function reportJudgment(classification: Exclude<ClassificationResult, { kind: "unclassified" }>) {
  const judgment = classification.kind === "classified" ? classification.judgment : undefined;
  return {
    ...(judgment ? { backend: judgment.backend } : {}),
    ...(judgment?.model !== undefined ? { model: judgment.model } : {}),
    ...(judgment?.confidence !== undefined ? { confidence: judgment.confidence } : {}),
  };
}

/**
 * The tier-selection fields. An unresolved selection arrives as an absent value,
 * so omitting the key is a true absence signal. A selection that resolved into a
 * tier named "none" keeps its key and reports the string. The candidate arrays
 * follow the selection keys so the serialized order matches the documented
 * example.
 */
function reportSelection(
  display: PreviewTierDisplay,
  candidates: { requestedCandidates: string[]; fallbackCandidates: string[] },
) {
  return {
    ...(display.selectedTier !== undefined ? { selectedTier: display.selectedTier } : {}),
    ...(display.fallbackReason !== undefined ? { fallbackReason: display.fallbackReason } : {}),
    ...candidates,
    ...(display.signInNote !== undefined ? { signInNote: display.signInNote } : {}),
    ...(display.defaultTier !== undefined ? { defaultTier: display.defaultTier } : {}),
    ...(display.selected !== undefined ? { selected: display.selected } : {}),
    ...(display.explicitBoundary
      ? {
          fallbackBoundary: "explicit" as const,
          attemptedTiers: display.attemptedTiers ?? [],
        }
      : {}),
  };
}

export function buildPreviewReport(input: {
  prompt: string;
  classification: Exclude<ClassificationResult, { kind: "unclassified" }>;
  display: PreviewTierDisplay;
}): BifrostPreviewSuccess {
  const { prompt, classification, display } = input;
  const attempt = classification.classifierAttempt;
  return {
    ok: true,
    prompt,
    source: classification.kind === "classified" ? classification.source : "fallback",
    ...reportJudgment(classification),
    ...(attempt ? { classifierAttempt: attempt } : {}),
    tier: classification.tier,
    strategy: display.strategy,
    ...reportSelection(display, {
      requestedCandidates: display.requestedCandidateLines,
      fallbackCandidates: display.fallbackCandidateLines,
    }),
  };
}

export function serializePreviewReport(report: BifrostPreviewReport): string {
  return JSON.stringify(report);
}

export type BifrostTracePreview = RouteDecisionSummary & {
  readonly classifierDisclosure: {
    readonly enabled: boolean;
    readonly configuredClassifierMayReceivePrompt: boolean;
  };
};

export function buildTracePreview(
  summary: RouteDecisionSummary,
  classifierEnabled: boolean,
): BifrostTracePreview {
  return {
    ...summary,
    classifierDisclosure: {
      enabled: classifierEnabled,
      configuredClassifierMayReceivePrompt: classifierEnabled,
    },
  };
}

/**
 * The attempt line is diagnostic detail, not a second judgment. Print it only
 * when it says something the accepted classification does not already state: a
 * non-success outcome, a non-default fallback, another backend, or a different
 * model or confidence. An accepted attempt that simply repeats the
 * `classifier:` lines verbatim is dropped, so preview and trace agree.
 */
function shouldRenderClassifierAttempt(
  attempt: ClassifierAttemptSummary,
  accepted:
    | { readonly backend?: string; readonly model?: string; readonly confidence?: number }
    | undefined,
): boolean {
  if (attempt.outcome !== "success" || attempt.fallbackKind !== "none") return true;
  if (accepted === undefined || accepted.backend !== attempt.backend) return true;
  if (attempt.model !== undefined && attempt.model !== accepted.model) return true;
  return attempt.confidence !== undefined && attempt.confidence !== accepted.confidence;
}

/** The attempt block, built once so a new field cannot drift between views. */
function classifierAttemptLines(attempt: ClassifierAttemptSummary): string[] {
  return [
    `classifier attempt: ${attempt.backend} (${attempt.outcome}, fallback=${attempt.fallbackKind})`,
    ...(attempt.tier !== undefined ? [`classifier attempt tier: ${attempt.tier}`] : []),
    ...(attempt.model !== undefined ? [`classifier attempt model: ${attempt.model}`] : []),
    ...(attempt.confidence !== undefined
      ? [`classifier attempt confidence: ${attempt.confidence}`]
      : []),
  ];
}

function dimoutTraceLine(dimout: NonNullable<RouteDecisionSummary["dimout"]>): string {
  if (dimout.status === "neutral") return `Dimout: not applied (${dimout.reason.replaceAll("_", " ")})`;
  const count = dimout.alternativeCount ?? 0;
  const alternatives = `${count} eligible alternative${count === 1 ? "" : "s"}`;
  return dimout.status === "would_prefer"
    ? `Dimout: pressure reached; ${alternatives}; observe leaves selection unchanged`
    : `Dimout: pressure reached; selection pool limited to ${alternatives}`;
}

type TracePool = RouteDecisionSummary["fallback"];

function renderPool(label: string, pool: TracePool): string[] {
  if (!pool) return [];
  const lines = [`${label}: ${pool.tier} (${pool.strategy})`];
  for (const candidate of pool.candidates) {
    const evidence = candidate.exclusionEvidence
      ?.map(({ code, source }) => `${code} from ${source}`)
      .join(", ");
    lines.push(
      `  ${candidate.status}: ${candidate.model}${candidate.exclusion ? ` (${candidate.exclusion})` : ""}${evidence !== undefined && evidence !== "" ? `; evidence: ${evidence}` : ""}`,
    );
  }
  for (const entry of pool.unresolvedPatterns ?? []) {
    const evidence = entry.exclusionEvidence
      .map(({ code, source }) => `${code} from ${source}`)
      .join(", ");
    lines.push(`  excluded: ${entry.pattern} (${entry.exclusion}); evidence: ${evidence}`);
  }
  return lines;
}

function renderTracePools(trace: BifrostTracePreview): string[] {
  // Array-literal spread, not a push argument list: a valid tier can carry very
  // many rows, and push(...rows) overflows V8's argument limit with a
  // RangeError while an array literal keeps growing past it.
  if (trace.explicitBoundary === true && trace.attempted) {
    return [
      "fallback boundary: explicit",
      ...trace.attempted.flatMap((pool, index) => renderPool(`attempt ${index + 1}`, pool)),
    ];
  }
  return [...renderPool("requested", trace.requested), ...renderPool("fallback", trace.fallback)];
}

function renderAffinity(affinity: NonNullable<BifrostTracePreview["affinity"]>): string[] {
  const lines = [
    `affinity: ${affinity.mode} (${affinity.status}; source=${affinity.modeSource ?? "config"}; selection=${affinity.selection})`,
  ];
  if (affinity.status !== "not_applicable" && affinity.anchor) {
    lines.push(
      `  anchor: ${affinity.anchor.modelKey} at ${formatDiagnosticTimestamp(affinity.anchor.lastSuccessfulDispatchAt)}`,
    );
  }
  if (affinity.strategyWinner !== undefined && affinity.strategyWinner !== "") lines.push(`  strategy winner: ${affinity.strategyWinner}`);
  if (affinity.selectedModel !== undefined && affinity.selectedModel !== "") lines.push(`  selected model: ${affinity.selectedModel}`);
  if (affinity.selectedTier !== undefined && affinity.selectedTier !== "") lines.push(`  selected tier: ${affinity.selectedTier}`);
  return lines;
}

function renderClassifierDisclosure(trace: BifrostTracePreview): string[] {
  const enabled = trace.classifierDisclosure.enabled;
  return [
    `classification: ${trace.classification.source}${trace.classification.tier !== undefined && trace.classification.tier !== "" ? ` → ${trace.classification.tier}` : ""}`,
    `classifier disclosure: ${
      enabled
        ? "enabled; the configured classifier may receive the preview prompt"
        : "disabled; preview prompt is not sent to a classifier"
    }`,
  ];
}

function renderAcceptedClassifier(trace: BifrostTracePreview): string[] {
  const classifier = trace.classification.classifier;
  if (!classifier) return [];
  return [
    `classifier: ${classifier.backend}`,
    ...(classifier.model !== undefined ? [`classifier model: ${classifier.model}`] : []),
    ...(classifier.confidence !== undefined
      ? [`classifier confidence: ${classifier.confidence}`]
      : []),
  ];
}

export function renderTracePreview(trace: BifrostTracePreview): string[] {
  const traceAttempt = trace.classifierAttempt;
  const head = [
    "--- route trace v1 ---",
    `outcome: ${trace.outcome}`,
    ...(trace.error ? [`error: ${trace.error}`] : []),
    ...renderClassifierDisclosure(trace),
    ...(trace.dimout ? [dimoutTraceLine(trace.dimout)] : []),
    ...renderAcceptedClassifier(trace),
    ...(traceAttempt && shouldRenderClassifierAttempt(traceAttempt, trace.classification.classifier)
      ? classifierAttemptLines(traceAttempt)
      : []),
  ];
  const tail = [
    ...(trace.fallbackReason ? [`fallback reason: ${trace.fallbackReason}`] : []),
    ...(trace.affinity ? renderAffinity(trace.affinity) : []),
    ...(trace.selectedStrategy ? [`selected strategy: ${trace.selectedStrategy}`] : []),
    `selected: ${trace.selected !== undefined && trace.selected !== "" ? `${trace.selectedTier} → ${trace.selected}` : "none"}`,
    "----------------------",
  ];
  // Array-literal concatenation, never push(...rows): a valid tier can carry
  // very many rows and a spread argument list overflows V8's limit.
  return [...head, ...renderTracePools(trace), ...tail];
}

function renderPreviewJudgment(report: BifrostPreviewSuccess): string[] {
  if (report.backend === undefined || report.backend === "") return [];
  // The JSON report omits absent fields; the human view keeps the historical
  // "none" / "n/a" placeholders so the TUI output does not change.
  return [
    `backend:   ${report.backend}`,
    `model:     ${report.model ?? "none"}`,
    `confidence:${report.confidence === undefined ? " n/a" : ` ${report.confidence}`}`,
  ];
}

function renderPreviewCandidates(report: BifrostPreviewSuccess): string[] {
  // Truthiness on defaultTier preserves the original renderer contract: an
  // empty-string tier name is treated as absent rather than rendered as a header.
  const showsFallback =
    report.fallbackCandidates.length > 0 &&
    Boolean(report.defaultTier) &&
    report.defaultTier !== report.tier;
  // Array-literal concatenation, never push(...rows), so a very large pool
  // still renders instead of overflowing the argument limit.
  return [
    `requested candidates (${report.tier}):`,
    ...report.requestedCandidates,
    ...(showsFallback
      ? [`fallback candidates (${report.defaultTier}):`, ...report.fallbackCandidates]
      : []),
  ];
}

function renderPreviewBoundary(report: BifrostPreviewSuccess): string[] {
  if (report.fallbackBoundary !== "explicit") return [];
  return [
    "fallback boundary: explicit",
    ...(report.attemptedTiers ?? []).flatMap((attemptedTier, index) => [
      `attempt ${index + 1} (${attemptedTier.tier}, ${attemptedTier.strategy}):`,
      ...attemptedTier.candidates.map((candidate) => `  ${candidate}`),
    ]),
  ];
}

export function renderPreviewReport(report: BifrostPreviewSuccess): string[] {
  const attempt = report.classifierAttempt;
  const showAttempt =
    attempt !== undefined &&
    shouldRenderClassifierAttempt(attempt, {
      ...(report.backend !== undefined ? { backend: report.backend } : {}),
      ...(report.model !== undefined ? { model: report.model } : {}),
      ...(report.confidence !== undefined ? { confidence: report.confidence } : {}),
    });

  return [
    "--- preview ---",
    `prompt:    ${report.prompt}`,
    `source:    ${report.source}`,
    ...renderPreviewJudgment(report),
    ...(showAttempt ? classifierAttemptLines(attempt) : []),
    `tier:      ${report.tier}`,
    `strategy:  ${report.strategy}`,
    `selected tier: ${report.selectedTier ?? PREVIEW_NONE}`,
    ...(report.fallbackReason !== undefined && report.fallbackReason !== "" ? [`fallback:  ${report.fallbackReason}`] : []),
    ...(report.signInNote !== undefined && report.signInNote !== "" ? [`sign-in:  ${report.signInNote}`] : []),
    ...renderPreviewCandidates(report),
    ...renderPreviewBoundary(report),
    `selected:  ${report.selected ?? PREVIEW_NONE}`,
    "---------------",
  ];
}

export function renderPreviewFailureReport(report: BifrostPreviewFailure): string[] {
  const attempt = report.classifierAttempt;
  return [
    "--- preview ---",
    `prompt:    ${report.prompt}`,
    "source:    unclassified",
    ...(attempt ? classifierAttemptLines(attempt) : []),
    `result:    ${report.error}`,
    "selected:  none",
    "---------------",
  ];
}
