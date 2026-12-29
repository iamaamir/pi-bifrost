// Passive inspection of one effective configuration path. This module only
// reads the loader result and an optional loaded runtime snapshot; it never
// writes files, resolves provider auth, probes models, reloads, or calls a
// classifier.

import {
  DEFAULT_RUNTIME_SETTINGS,
  classifierTotalTimeoutIssue,
  mergeConfig,
  validateConfig,
  validateTierPolicyConfig,
  type BifrostConfig,
  type ConfigIssue,
} from "./config.ts";
import { defaultConfig, type ConfigLoadedLayer, type ConfigLoadResult } from "./config-load.ts";
import { resolveConfigSchemaPath, validateEffectiveConfigStructure } from "./config-schema.ts";

export const MAX_CONFIG_PATH_CHARS = 512;
export const MAX_CONFIG_PATH_SEGMENTS = 32;
export const MAX_CONFIG_PATH_VALUE_CHARS = 1_200;
export const MAX_CONFIG_PATH_ISSUES = 12;
const MAX_CONFIG_PATH_NOTES = 8;
const MAX_PROVENANCE_STEPS = 4_096;

export type ConfigPathState =
  | "default"
  | "explicit"
  | "mixed"
  | "unset"
  | "invalid"
  | "unknown_path"
  | "usage";

export type ConfigPathSource = "default" | "global" | "workspace" | "project";

export type ConfigPathOrigin =
  | { readonly kind: "none" }
  | { readonly kind: "default" }
  | { readonly kind: "layer"; readonly layer: Exclude<ConfigPathSource, "default"> }
  | { readonly kind: "mixed"; readonly sources: readonly ConfigPathSource[] };

export type ConfigPathValueView =
  | { readonly kind: "absent" }
  | { readonly kind: "redacted" }
  | { readonly kind: "value"; readonly value: unknown; readonly redacted?: true }
  | { readonly kind: "truncated"; readonly preview: string };

export interface ConfigPathOverride {
  readonly layer: ConfigPathSource;
  readonly value: ConfigPathValueView;
}

export type ConfigPathRuntime =
  | { readonly availability: "available"; readonly value: ConfigPathValueView }
  | { readonly availability: "unavailable"; readonly reason: string };

export type ConfigPathRuntimeInput =
  | { readonly available: true; readonly config: BifrostConfig }
  | { readonly available: false; readonly reason: string };

export interface ConfigPathInspection {
  readonly operation: "inspect-path";
  readonly status: "ok" | "usage";
  readonly path: string;
  readonly canonicalPath?: string;
  readonly state: ConfigPathState;
  readonly origin: ConfigPathOrigin;
  readonly value: ConfigPathValueView;
  readonly runtime: ConfigPathRuntime;
  readonly overridden: readonly ConfigPathOverride[];
  readonly issues: readonly ConfigIssue[];
  readonly omittedIssues: number;
  readonly notes: readonly string[];
  readonly reason?: string;
}

export interface InspectConfigPathInput {
  readonly path: unknown;
  /** Read lazily so malformed and unsupported paths never read config layers. */
  readonly loaded: ConfigLoadResult | (() => ConfigLoadResult);
  readonly runtime: ConfigPathRuntimeInput | (() => ConfigPathRuntimeInput);
}

export type ConfigPathParseResult =
  | { readonly ok: true; readonly segments: readonly string[]; readonly canonicalPath: string }
  | { readonly ok: false; readonly reason: string };

interface LookupResult {
  readonly found: boolean;
  readonly value?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function pointerEscape(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function arrayIndexSegment(segment: string): boolean {
  return /^(0|[1-9]\d*)$/u.test(segment) && Number.isSafeInteger(Number(segment));
}

type ParsedSegments =
  | { readonly ok: true; readonly segments: string[] }
  | { readonly ok: false; readonly reason: string };

function decodePointerSegment(raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  let decoded = "";
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!;
    if (char !== "~") {
      decoded += char;
      continue;
    }
    const next = raw[index + 1];
    if (next === "0") {
      decoded += "~";
      index++;
      continue;
    }
    if (next === "1") {
      decoded += "/";
      index++;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, value: decoded };
}

function parsePointerSegments(input: string): ParsedSegments {
  const segments: string[] = [];
  for (const raw of input.slice(1).split("/")) {
    const decoded = decodePointerSegment(raw);
    if (!decoded.ok) {
      return { ok: false, reason: "JSON Pointer path contains an invalid ~ escape; only ~0 and ~1 are supported." };
    }
    segments.push(decoded.value);
  }
  return { ok: true, segments };
}

function parseSegments(input: string): ParsedSegments {
  const parsed: ParsedSegments = input.startsWith("/")
    ? parsePointerSegments(input)
    : { ok: true, segments: input.split(".") };
  if (!parsed.ok) return parsed;
  if (parsed.segments.length > MAX_CONFIG_PATH_SEGMENTS) {
    return { ok: false, reason: `Configuration path exceeds the ${MAX_CONFIG_PATH_SEGMENTS}-segment limit.` };
  }
  if (parsed.segments.some((segment) => segment.length === 0)) {
    return { ok: false, reason: "Configuration path segments must not be empty." };
  }
  return parsed;
}

/** Parse dotted paths (`debug.enabled`) or RFC 6901 JSON Pointer paths. */
export function parseConfigPath(input: unknown): ConfigPathParseResult {
  if (typeof input !== "string") return { ok: false, reason: "Configuration path must be a string." };
  if (input.length === 0) return { ok: false, reason: "Configuration path must not be empty." };
  if (input.length > MAX_CONFIG_PATH_CHARS) {
    return { ok: false, reason: `Configuration path exceeds the ${MAX_CONFIG_PATH_CHARS}-character limit.` };
  }
  const parsed = parseSegments(input);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    segments: parsed.segments,
    canonicalPath: `/${parsed.segments.map(pointerEscape).join("/")}`,
  };
}

function lookupStep(current: unknown, segment: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (Array.isArray(current)) {
    if (!arrayIndexSegment(segment)) return { ok: false };
    const index = Number(segment);
    if (index >= current.length) return { ok: false };
    return { ok: true, value: current[index] };
  }
  if (!isRecord(current) || !Object.hasOwn(current, segment)) return { ok: false };
  return { ok: true, value: current[segment] };
}

function lookupPath(value: unknown, segments: readonly string[]): LookupResult {
  let current: unknown = value;
  for (const segment of segments) {
    const step = lookupStep(current, segment);
    if (!step.ok || step.value === undefined) return { found: false };
    current = step.value;
  }
  return { found: true, value: current };
}

const SENSITIVE_KEYS = new Set([
  "apikey", "token", "accesstoken", "refreshtoken", "authtoken", "bearer",
  "authorization", "password", "passwd", "secret", "clientsecret", "credential",
  "credentials", "cookie", "setcookie", "privatekey", "secretkey", "sessionkey",
  "systemprompt", "prompt", "criteria",
]);

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

function sensitiveKey(key: string): boolean {
  const normalized = normalizedKey(key);
  if (SENSITIVE_KEYS.has(normalized)) return true;
  if (normalized.endsWith("tokens")) return false;
  return /(?:apikey|secret|password|passwd|credential|token)$/u.test(normalized);
}

function sensitivePath(segments: readonly string[]): boolean {
  if (segments.some(sensitiveKey)) return true;
  return segments[0] === "classifier"
    && (segments[1] === "criteria" || segments[1] === "systemPrompt");
}

interface RedactionState {
  changed: boolean;
}

function redactValue(value: unknown, path: readonly string[], depth: number, state: RedactionState): unknown {
  if (depth > 160) {
    state.changed = true;
    return "[redacted]";
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => redactValue(entry, [...path, String(index)], depth + 1, state));
  }
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const childPath = [...path, key];
    const redacted = sensitiveKey(key) || sensitivePath(childPath);
    let next: unknown;
    if (redacted) {
      state.changed = true;
      next = "[redacted]";
    } else {
      next = redactValue(entry, childPath, depth + 1, state);
    }
    Object.defineProperty(result, key, { value: next, enumerable: true, writable: true, configurable: true });
  }
  return result;
}

/** Copy a JSON-like value, replacing credential-like keys and prompt content. */
export function redactConfigValue(value: unknown): unknown {
  return redactValue(value, [], 0, { changed: false });
}

function valueView(present: boolean, value: unknown, path: readonly string[]): ValueViewResult {
  if (!present) return { view: { kind: "absent" }, truncated: false, redacted: false };
  if (sensitivePath(path)) return { view: { kind: "redacted" }, truncated: false, redacted: true };
  const state: RedactionState = { changed: false };
  const redacted = redactValue(value, path, 0, state);
  const text = JSON.stringify(redacted) ?? "";
  if (text.length > MAX_CONFIG_PATH_VALUE_CHARS) {
    return {
      view: { kind: "truncated", preview: text.slice(0, MAX_CONFIG_PATH_VALUE_CHARS) },
      truncated: true,
      redacted: state.changed,
    };
  }
  return {
    view: { kind: "value", value: redacted, ...(state.changed ? { redacted: true as const } : {}) },
    truncated: false,
    redacted: state.changed,
  };
}

interface SourceDoc {
  readonly label: ConfigPathSource;
  readonly value: Record<string, unknown>;
}

interface Stage {
  readonly label: ConfigPathSource;
  readonly config: Record<string, unknown>;
}

interface TraversalBudget {
  steps: number;
}

function inspectionDefaults(loaded: ConfigLoadResult): {
  readonly config: Record<string, unknown>;
  readonly hasAuthoredRules: boolean;
} {
  const hasAuthoredRules = loaded.loadedLayers.some((layer) => Object.hasOwn(layer.semantic, "rules"));
  const base = defaultConfig();
  const rules = hasAuthoredRules ? base.rules : loaded.config.rules;
  return {
    config: {
      ...(base as unknown as Record<string, unknown>),
      ...(rules === undefined ? {} : { rules }),
      cache: { ...DEFAULT_RUNTIME_SETTINGS.cache },
      reliability: { ...DEFAULT_RUNTIME_SETTINGS.reliability },
      debug: { ...DEFAULT_RUNTIME_SETTINGS.debug },
    },
    hasAuthoredRules,
  };
}

function buildStages(loaded: ConfigLoadResult): { readonly defaults: Record<string, unknown>; readonly stages: readonly Stage[]; readonly sources: readonly SourceDoc[] } {
  const { config: defaults } = inspectionDefaults(loaded);
  const stages: Stage[] = [{ label: "default", config: defaults }];
  const sources: SourceDoc[] = [{ label: "default", value: defaults }];
  let current = defaults as unknown as BifrostConfig;
  for (const layer of loaded.loadedLayers as readonly ConfigLoadedLayer[]) {
    current = mergeConfig(current, layer.semantic as BifrostConfig);
    stages.push({ label: layer.layer, config: current as unknown as Record<string, unknown> });
    sources.push({ label: layer.layer, value: layer.semantic });
  }
  return { defaults, stages, sources };
}

const SOURCE_ORDER: readonly ConfigPathSource[] = ["default", "global", "workspace", "project"];
const SHALLOW_KEYS = new Set(["categoryStrategies", "models", "cache", "debug", "reliability", "probe"]);

function orderedSources(sources: Iterable<ConfigPathSource>): ConfigPathSource[] {
  const present = new Set(sources);
  return SOURCE_ORDER.filter((source) => present.has(source));
}

interface SourcePresence {
  readonly label: ConfigPathSource;
  readonly lookup: LookupResult;
}

function sourceLookup(sources: readonly SourceDoc[], path: readonly string[]): SourcePresence[] {
  return sources.map((source) => ({ label: source.label, lookup: lookupPath(source.value, path) }));
}

function latestSourceWithPath(sources: readonly SourceDoc[], path: readonly string[]): ConfigPathSource | undefined {
  for (let index = sources.length - 1; index >= 0; index--) {
    const source = sources[index];
    if (source && lookupPath(source.value, path).found) return source.label;
  }
  return undefined;
}

function presenceContributors(
  sources: readonly SourceDoc[],
  path: readonly string[],
  requireRecord = false,
): Set<ConfigPathSource> {
  const result = new Set<ConfigPathSource>();
  for (const { label, lookup } of sourceLookup(sources, path)) {
    if (!lookup.found) continue;
    if (requireRecord && !isRecord(lookup.value)) continue;
    result.add(label);
  }
  if (result.size > 1 && result.has("default")) result.delete("default");
  return result;
}

interface TierEntryState {
  readonly kind: "absent" | "scalar" | "object";
  readonly owner?: ConfigPathSource;
  readonly keys: ReadonlyMap<string, ConfigPathSource>;
  readonly explicitOwner?: ConfigPathSource;
}

function tierEntryOf(
  source: SourceDoc,
  containerPath: readonly string[],
  tier: string,
): { readonly present: false } | { readonly present: true; readonly value: unknown } {
  const container = lookupPath(source.value, containerPath);
  if (!container.found || !isRecord(container.value) || !Object.hasOwn(container.value, tier)) {
    return { present: false };
  }
  return { present: true, value: container.value[tier] };
}

function applyTierEntry(state: TierEntryState, entry: unknown, label: ConfigPathSource): TierEntryState {
  if (entry === null) return { kind: "absent", keys: new Map() };
  if (!isRecord(entry)) return { kind: "scalar", owner: label, keys: new Map() };
  const previous = state.kind === "object" ? state : undefined;
  const keys = new Map(previous?.keys ?? []);
  for (const key of Object.keys(entry)) keys.set(key, label);
  return {
    kind: "object",
    keys,
    explicitOwner: previous ? previous.explicitOwner : label,
  };
}

function tierEntryState(sources: readonly SourceDoc[], containerPath: readonly string[], tier: string): TierEntryState {
  let state: TierEntryState = { kind: "absent", keys: new Map() };
  for (const source of sources) {
    const entry = tierEntryOf(source, containerPath, tier);
    if (entry.present) state = applyTierEntry(state, entry.value, source.label);
  }
  return state;
}

function criteriaTierState(sources: readonly SourceDoc[], tier: string): TierEntryState {
  return tierEntryState(sources, ["classifier", "criteria"], tier);
}

function tierPolicyState(sources: readonly SourceDoc[], tier: string): TierEntryState {
  return tierEntryState(sources, ["tierPolicies"], tier);
}

function tierEntryContributors(state: TierEntryState): Set<ConfigPathSource> {
  if (state.kind === "scalar" && state.owner) return new Set([state.owner]);
  if (state.kind !== "object") return new Set();
  const owners = [...new Set(state.keys.values())];
  if (owners.length > 0) return new Set(owners);
  if (state.explicitOwner) return new Set([state.explicitOwner]);
  return new Set();
}

function tierEntryFieldContributor(state: TierEntryState, field: string): Set<ConfigPathSource> {
  const owner = state.kind === "object" ? state.keys.get(field) : undefined;
  return owner ? new Set([owner]) : new Set();
}

function routingProvidersContributors(sources: readonly SourceDoc[], tier?: string): Set<ConfigPathSource> {
  const path = tier === undefined
    ? ["routingScope", "providers"]
    : ["routingScope", "tiers", tier, "providers"];
  const result = new Set<ConfigPathSource>();
  for (const { label, lookup } of sourceLookup(sources, path)) {
    if (lookup.found) result.add(label);
  }
  return result;
}

function scanObjectContributors(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (!isRecord(value)) {
    const latest = latestSourceWithPath(sources, path);
    return latest === undefined ? new Set<ConfigPathSource>() : new Set<ConfigPathSource>([latest]);
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return presenceContributors(sources, path, true);
  const result = new Set<ConfigPathSource>();
  for (const key of keys) {
    if (budget.steps <= 0) {
      for (const label of presenceContributors(sources, path, true)) result.add(label);
      break;
    }
    budget.steps--;
    for (const label of contributorsForPath([...path, key], value[key], sources, budget)) result.add(label);
  }
  return result;
}

function objectFieldContributor(
  path: readonly string[],
  sources: readonly SourceDoc[],
): Set<ConfigPathSource> {
  const label = latestSourceWithPath(sources, path);
  return label === undefined ? new Set() : new Set([label]);
}

function criteriaContributors(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (path.length === 2) return scanObjectContributors(path, value, sources, budget);
  const state = criteriaTierState(sources, path[2]!);
  if (path.length === 3) return tierEntryContributors(state);
  return tierEntryFieldContributor(state, path[3]!);
}

function backendContributors(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (path.length === 2) return scanObjectContributors(path, value, sources, budget);
  if (path[2] !== "metrics") return objectFieldContributor(path.slice(0, 3), sources);
  if (path.length === 3) return scanObjectContributors(path, value, sources, budget);
  return objectFieldContributor(path.slice(0, 4), sources);
}

function classifierContributors(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (path.length === 1) return scanObjectContributors(path, value, sources, budget);
  const key = path[1]!;
  if (key === "criteria") return criteriaContributors(path, value, sources, budget);
  if (key === "typesafe" || key === "piNative") return backendContributors(path, value, sources, budget);
  return objectFieldContributor(path.slice(0, 2), sources);
}

function tierPoliciesContributors(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (path.length === 1) return scanObjectContributors(path, value, sources, budget);
  const state = tierPolicyState(sources, path[1]!);
  if (path.length === 2) return tierEntryContributors(state);
  return tierEntryFieldContributor(state, path[2]!);
}

function routingScopeContributors(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (path.length === 1) return scanObjectContributors(path, value, sources, budget);
  if (path[1] === "providers") return routingProvidersContributors(sources);
  if (path[1] !== "tiers") return new Set();
  if (path.length === 2) return scanObjectContributors(path, value, sources, budget);
  const tier = path[2]!;
  if (path.length === 3) {
    if (isRecord(value) && Object.hasOwn(value, "providers")) return routingProvidersContributors(sources, tier);
    return presenceContributors(sources, path, true);
  }
  if (path[3] === "providers") return routingProvidersContributors(sources, tier);
  return new Set();
}

function contributorsForPath(
  path: readonly string[],
  value: unknown,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (budget.steps <= 0) return presenceContributors(sources, path, true);
  budget.steps--;
  const top = path[0];
  if (top === undefined) return new Set();
  if (top === "classifier") return classifierContributors(path, value, sources, budget);
  if (top === "tierPolicies") return tierPoliciesContributors(path, value, sources, budget);
  if (top === "routingScope") return routingScopeContributors(path, value, sources, budget);
  if (SHALLOW_KEYS.has(top)) {
    if (path.length === 1) return scanObjectContributors(path, value, sources, budget);
    return objectFieldContributor(path.slice(0, 2), sources);
  }
  const owner = latestSourceWithPath(sources, path.slice(0, 1));
  return owner === undefined ? new Set() : new Set([owner]);
}

function originOf(sources: ReadonlySet<ConfigPathSource>): ConfigPathOrigin {
  const ordered = orderedSources(sources);
  if (ordered.length === 0) return { kind: "none" };
  if (ordered.length === 1) {
    const only = ordered[0]!;
    return only === "default" ? { kind: "default" } : { kind: "layer", layer: only };
  }
  return { kind: "mixed", sources: ordered };
}

function issueMatchesPath(issue: ConfigIssue, path: readonly string[]): boolean {
  if (!issue.path) return false;
  const target = path.join(".");
  return issue.path === target
    || issue.path.startsWith(`${target}.`)
    || target.startsWith(`${issue.path}.`);
}

function publicIssue(issue: ConfigIssue): ConfigIssue {
  return {
    severity: issue.severity,
    ...(issue.code === undefined ? {} : { code: issue.code }),
    ...(issue.path === undefined ? {} : { path: issue.path }),
    message: issue.message,
  };
}

function uniqueIssues(issues: readonly ConfigIssue[]): ConfigIssue[] {
  const seen = new Set<string>();
  const result: ConfigIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.severity}:${issue.code ?? ""}:${issue.path ?? ""}:${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(publicIssue(issue));
  }
  return result;
}

function effectivePathIssues(loaded: ConfigLoadResult, path: readonly string[]): ConfigIssue[] {
  const effective = [
    ...validateEffectiveConfigStructure(loaded.config),
    ...validateConfig(loaded.config),
    ...validateTierPolicyConfig(loaded.config),
  ];
  const timeout = classifierTotalTimeoutIssue(loaded.config);
  if (timeout) effective.push(timeout);
  return effective.filter((issue) => issueMatchesPath(issue, path));
}

function sourcePathIssues(
  loaded: ConfigLoadResult,
  path: readonly string[],
  contributors: ReadonlySet<ConfigPathSource>,
): { readonly issues: ConfigIssue[]; readonly omitted: number } {
  const issues: ConfigIssue[] = [];
  let omitted = 0;
  for (const layer of loaded.loadedLayers) {
    if (!contributors.has(layer.layer)) continue;
    const matched = layer.structuralIssues.filter((issue) => issueMatchesPath(issue, path));
    issues.push(...matched);
    const hidden = layer.structuralIssueTotal - layer.structuralIssues.length;
    if (hidden > 0 && matched.length === layer.structuralIssues.length) omitted += hidden;
  }
  return { issues, omitted };
}

function relevantIssues(
  loaded: ConfigLoadResult,
  path: readonly string[],
  contributors: ReadonlySet<ConfigPathSource>,
): { readonly issues: ConfigIssue[]; readonly sourceOmitted: number } {
  const effective = effectivePathIssues(loaded, path);
  const source = sourcePathIssues(loaded, path, contributors);
  return { issues: uniqueIssues([...effective, ...source.issues]), sourceOmitted: source.omitted };
}

interface ValueViewResult {
  readonly view: ConfigPathValueView;
  readonly truncated: boolean;
  readonly redacted: boolean;
}

interface RuntimeViewResult {
  readonly result: ConfigPathRuntime;
  readonly truncated: boolean;
  readonly redacted: boolean;
}

function runtimeResult(
  runtime: ConfigPathRuntimeInput,
  path: readonly string[],
): RuntimeViewResult {
  if (!runtime.available) {
    return { result: { availability: "unavailable", reason: runtime.reason }, truncated: false, redacted: false };
  }
  const lookup = lookupPath(runtime.config, path);
  const view = valueView(lookup.found, lookup.value, path);
  return {
    result: { availability: "available", value: view.view },
    truncated: view.truncated,
    redacted: view.redacted,
  };
}

function unavailableRuntime(reason: string): ConfigPathRuntime {
  return { availability: "unavailable", reason };
}

function usageResult(input: InspectConfigPathInput, reason: string): ConfigPathInspection {
  const path = typeof input.path === "string" ? input.path : "";
  return {
    operation: "inspect-path",
    status: "usage",
    path,
    state: "usage",
    origin: { kind: "none" },
    value: { kind: "absent" },
    runtime: unavailableRuntime("path was not inspected"),
    overridden: [],
    issues: [],
    omittedIssues: 0,
    notes: [],
    reason,
  };
}

function unsupportedPathResult(
  segments: readonly string[],
  canonicalPath: string,
  reason: string,
): ConfigPathInspection {
  return {
    operation: "inspect-path",
    status: "usage",
    path: segments.join("."),
    canonicalPath,
    state: "unknown_path",
    origin: { kind: "none" },
    value: { kind: "absent" },
    runtime: unavailableRuntime("path was not inspected because it is unsupported"),
    overridden: [],
    issues: [],
    omittedIssues: 0,
    notes: [],
    reason,
  };
}

function collectContributors(
  segments: readonly string[],
  finalLookup: LookupResult,
  sources: readonly SourceDoc[],
  budget: TraversalBudget,
): Set<ConfigPathSource> {
  if (!finalLookup.found) return new Set();
  const contributors = contributorsForPath(segments, finalLookup.value, sources, budget);
  if (contributors.size > 0) return contributors;
  const fallback = latestSourceWithPath(sources, segments);
  return fallback === undefined ? new Set() : new Set([fallback]);
}

function pathState(found: boolean, invalid: boolean, origin: ConfigPathOrigin): ConfigPathState {
  if (invalid) return "invalid";
  if (!found) return "unset";
  if (origin.kind === "default") return "default";
  if (origin.kind === "mixed") return "mixed";
  if (origin.kind === "layer") return "explicit";
  return "unset";
}

interface OverrideCollection {
  readonly overrides: ConfigPathOverride[];
  readonly truncated: boolean;
  readonly redacted: boolean;
}

function collectOverrides(
  stages: readonly Stage[],
  segments: readonly string[],
  origin: ConfigPathOrigin,
  state: ConfigPathState,
): OverrideCollection {
  const stopAt = origin.kind === "layer" ? origin.layer : undefined;
  if (stopAt === undefined && state !== "unset") return { overrides: [], truncated: false, redacted: false };
  const overrides: ConfigPathOverride[] = [];
  let truncated = false;
  let redacted = false;
  for (const stage of stages) {
    if (stopAt !== undefined && stage.label === stopAt) break;
    const lookup = lookupPath(stage.config, segments);
    if (!lookup.found) continue;
    const view = valueView(true, lookup.value, segments);
    overrides.push({ layer: stage.label, value: view.view });
    truncated ||= view.truncated;
    redacted ||= view.redacted;
  }
  return { overrides, truncated, redacted };
}

function addNote(notes: string[], condition: boolean, message: string): void {
  if (condition) notes.push(message);
}

interface InspectionNoteInput {
  readonly value: ValueViewResult;
  readonly overrides: OverrideCollection;
  readonly state: ConfigPathState;
  readonly loaded: ConfigLoadResult;
  readonly omittedIssues: number;
  readonly sourceOmitted: number;
  readonly runtime: RuntimeViewResult;
}

function inspectionNotes(input: InspectionNoteInput): string[] {
  const notes: string[] = [];
  addNote(notes, input.value.truncated, `Value preview was truncated to ${MAX_CONFIG_PATH_VALUE_CHARS} characters.`);
  addNote(notes, input.value.redacted, "Sensitive values are redacted and reported as \"[redacted]\".");
  addNote(notes, input.overrides.truncated, "An overridden value preview was truncated.");
  addNote(notes, input.overrides.redacted && !input.value.redacted, "Sensitive overridden values are redacted.");
  addNote(notes, input.state === "unset" && input.overrides.overrides.length > 0,
    "A higher-precedence layer removed this value (for example with a null criterion or a direct classifier backend).");
  addNote(notes, input.loaded.diagnostics.length > 0,
    `${input.loaded.diagnostics.length} configuration layer diagnostic(s) exist; layers with load errors were skipped. Run inspect for source diagnostics.`);
  addNote(notes, input.omittedIssues > 0, `${input.omittedIssues} issue(s) were omitted from this result.`);
  addNote(notes, input.sourceOmitted > 0, "Some source schema findings were omitted from the bounded per-layer diagnostics.");
  addNote(notes, input.runtime.truncated, "The runtime value preview was truncated.");
  addNote(notes, input.runtime.redacted && !input.value.redacted, "Sensitive runtime values are redacted.");
  return notes;
}

/** Inspect one schema-supported path from loaded source layers and runtime state. */
export function inspectConfigPath(input: InspectConfigPathInput): ConfigPathInspection {
  const parsed = parseConfigPath(input.path);
  if (!parsed.ok) return usageResult(input, parsed.reason);
  const schema = resolveConfigSchemaPath(parsed.segments);
  if (!schema.supported) return unsupportedPathResult(parsed.segments, parsed.canonicalPath, schema.reason);

  const loaded = typeof input.loaded === "function" ? input.loaded() : input.loaded;
  const runtimeInput = typeof input.runtime === "function" ? input.runtime() : input.runtime;
  const { stages, sources } = buildStages(loaded);
  const budget: TraversalBudget = { steps: MAX_PROVENANCE_STEPS };
  const finalLookup = lookupPath(stages[stages.length - 1]!.config, parsed.segments);
  const contributors = collectContributors(parsed.segments, finalLookup, sources, budget);
  const relevant = relevantIssues(loaded, parsed.segments, contributors);
  const effectiveErrors = relevant.issues.some((issue) => issue.severity === "error");
  const origin = finalLookup.found ? originOf(contributors) : { kind: "none" as const };
  const state = pathState(finalLookup.found, effectiveErrors, origin);

  const value = valueView(finalLookup.found, finalLookup.value, parsed.segments);
  const overrides = collectOverrides(stages, parsed.segments, origin, state);
  const visibleIssues = relevant.issues.slice(0, MAX_CONFIG_PATH_ISSUES);
  const omittedIssues = Math.max(relevant.issues.length - visibleIssues.length, relevant.sourceOmitted);
  const runtime = runtimeResult(runtimeInput, parsed.segments);
  const notes = inspectionNotes({
    value,
    overrides,
    state,
    loaded,
    omittedIssues,
    sourceOmitted: relevant.sourceOmitted,
    runtime,
  });

  return {
    operation: "inspect-path",
    status: "ok",
    path: parsed.segments.join("."),
    canonicalPath: parsed.canonicalPath,
    state,
    origin,
    value: value.view,
    runtime: runtime.result,
    overridden: overrides.overrides,
    issues: visibleIssues,
    omittedIssues,
    notes: notes.slice(0, MAX_CONFIG_PATH_NOTES),
  };
}
