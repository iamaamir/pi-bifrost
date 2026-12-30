// Passive inspection of one effective configuration path. This module only
// reads the loader result and an optional loaded runtime snapshot; it never
// writes files, resolves provider auth, probes models, reloads, or calls a
// classifier.

import { isDeepStrictEqual } from "node:util";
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
import {
  resolveConfigSchemaPath,
  validateConfigSourceStructureReport,
  validateEffectiveConfigStructure,
} from "./config-schema.ts";

export const MAX_CONFIG_PATH_CHARS = 512;
export const MAX_CONFIG_PATH_SEGMENTS = 32;
export const MAX_CONFIG_PATH_VALUE_CHARS = 1_200;
export const MAX_CONFIG_PATH_ISSUES = 12;
const MAX_CONFIG_PATH_NOTES = 8;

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

const MAX_REDACTION_NODES = 2_000;

interface RedactionState {
  changed: boolean;
  truncated: boolean;
  nodes: number;
}

function redactArray(value: readonly unknown[], path: readonly string[], depth: number, state: RedactionState): unknown[] {
  if (value.length > 256) state.truncated = true;
  const limit = Math.min(value.length, 256);
  const out: unknown[] = [];
  for (let index = 0; index < limit; index++) {
    out.push(redactValue(value[index], [...path, String(index)], depth + 1, state));
  }
  if (value.length > limit) out.push("[truncated]");
  return out;
}

function redactObjectEntry(
  result: Record<string, unknown>,
  rawKey: string,
  value: unknown,
  path: readonly string[],
  depth: number,
  state: RedactionState,
): void {
  const key = boundedPreviewKey(rawKey, state);
  const childPath = [...path, rawKey];
  const redacted = sensitiveKey(rawKey) || sensitivePath(childPath);
  if (redacted) state.changed = true;
  const next = redacted ? "[redacted]" : redactValue(value, childPath, depth + 1, state);
  Object.defineProperty(result, key, { value: next, enumerable: true, writable: true, configurable: true });
}

function redactObject(value: Record<string, unknown>, path: readonly string[], depth: number, state: RedactionState): Record<string, unknown> {
  const keys = Object.keys(value);
  if (keys.length > 256) state.truncated = true;
  const budget = Math.min(keys.length, 256);
  const result: Record<string, unknown> = {};
  let i = 0;
  for (; i < budget && state.nodes < MAX_REDACTION_NODES; i++) {
    const rawKey = keys[i]!;
    redactObjectEntry(result, rawKey, value[rawKey], path, depth, state);
  }
  if (i < keys.length) {
    Object.defineProperty(result, "[truncatedKeys]", { value: keys.length - i, enumerable: true, writable: true, configurable: true });
    state.truncated = true;
  }
  return result;
}

const MAX_PREVIEW_STRING_CHARS = MAX_CONFIG_PATH_VALUE_CHARS;

function boundedPreviewString(value: string, state: RedactionState): string {
  if (value.length <= MAX_PREVIEW_STRING_CHARS) return value;
  state.truncated = true;
  const hidden = value.length - MAX_PREVIEW_STRING_CHARS;
  return `${value.slice(0, MAX_PREVIEW_STRING_CHARS)}…[${hidden} chars truncated]`;
}

function boundedPreviewKey(value: string, state: RedactionState): string {
  if (value.length <= 256) return value;
  state.truncated = true;
  return `${value.slice(0, 256)}…`;
}

function redactValue(value: unknown, path: readonly string[], depth: number, state: RedactionState): unknown {
  if (state.nodes >= MAX_REDACTION_NODES) {
    state.truncated = true;
    return "[truncated]";
  }
  state.nodes++;
  if (depth > 32) {
    state.truncated = true;
    return "[truncated]";
  }
  if (typeof value === "string") return boundedPreviewString(value, state);
  if (Array.isArray(value)) return redactArray(value, path, depth, state);
  if (!isRecord(value)) return value;
  return redactObject(value, path, depth, state);
}

export interface RedactedConfigValue {
  readonly value: unknown;
  readonly truncated: boolean;
}

/** Copy a JSON-like value, replacing credential-like keys and prompt content. */
export function redactConfigValueDetailed(value: unknown): RedactedConfigValue {
  const state: RedactionState = { changed: false, truncated: false, nodes: 0 };
  return { value: redactValue(value, [], 0, state), truncated: state.truncated };
}

/** Copy a JSON-like value, replacing credential-like keys and prompt content. */
export function redactConfigValue(value: unknown): unknown {
  return redactConfigValueDetailed(value).value;
}

function valueView(present: boolean, value: unknown, path: readonly string[]): ValueViewResult {
  if (!present) return { view: { kind: "absent" }, truncated: false, redacted: false };
  if (sensitivePath(path)) return { view: { kind: "redacted" }, truncated: false, redacted: true };
  const state: RedactionState = { changed: false, truncated: false, nodes: 0 };
  const redacted = redactValue(value, path, 0, state);
  const text = JSON.stringify(redacted) ?? "";
  if (state.truncated || text.length > MAX_CONFIG_PATH_VALUE_CHARS) {
    return {
      view: { kind: "truncated", preview: boundedText(text, MAX_CONFIG_PATH_VALUE_CHARS) },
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
function orderedSources(sources: Iterable<ConfigPathSource>): ConfigPathSource[] {
  const present = new Set(sources);
  return SOURCE_ORDER.filter((source) => present.has(source));
}

interface Contribution {
  readonly layer: ConfigPathSource;
  readonly lookup: LookupResult;
}

function collectContributions(
  stages: readonly Stage[],
  sources: readonly SourceDoc[],
  segments: readonly string[],
): Contribution[] {
  let previous: LookupResult = { found: false };
  const out: Contribution[] = [];
  for (let index = 0; index < stages.length; index++) {
    const stage = stages[index]!;
    const source = sources[index];
    const current = stageValue(stage, segments);
    if (sourceContributes(source, segments, previous, current)) out.push({ layer: stage.label, lookup: current });
    previous = current;
  }
  return out;
}

function isMergedArrayPath(segments: readonly string[]): boolean {
  return (segments.length === 2 && segments[0] === "routingScope" && segments[1] === "providers")
    || (segments.length === 4 && segments[0] === "routingScope" && segments[1] === "tiers" && segments[3] === "providers");
}

function recordSurvivesInFinal(source: Record<string, unknown>, final: Record<string, unknown>): boolean {
  return Object.entries(source).some(([key, value]) => Object.hasOwn(final, key) && jsonEqual(final[key], value));
}

function arraySurvivesInFinal(source: readonly unknown[], final: readonly unknown[]): boolean {
  return source.some((item) => final.some((finalItem) => jsonEqual(finalItem, item)));
}

function sourceSurvivesInFinal(sourceLookup: LookupResult, finalLookup: LookupResult, segments: readonly string[]): boolean {
  if (!sourceLookup.found || !finalLookup.found) return false;
  if (jsonEqual(sourceLookup.value, finalLookup.value)) return true;
  const source = sourceLookup.value;
  const final = finalLookup.value;
  if (isRecord(source) && isRecord(final) && !isMergedArrayPath(segments)) return recordSurvivesInFinal(source, final);
  if (isMergedArrayPath(segments) && Array.isArray(source) && Array.isArray(final)) return arraySurvivesInFinal(source, final);
  return false;
}

function survivingSources(
  contributions: readonly { layer: ConfigPathSource; lookup: LookupResult }[],
  finalLookup: LookupResult,
  segments: readonly string[],
): ConfigPathSource[] {
  return contributions
    .filter((contribution) => sourceSurvivesInFinal(contribution.lookup, finalLookup, segments))
    .map((contribution) => contribution.layer);
}

function originOf(sources: readonly ConfigPathSource[], value: unknown, segments: readonly string[]): ConfigPathOrigin {
  const ordered = orderedSources(sources);
  if (ordered.length === 0) return { kind: "none" };
  if (ordered.length === 1) {
    const only = ordered[0]!;
    return only === "default" ? { kind: "default" } : { kind: "layer", layer: only };
  }
  if (!isRecord(value) && !isMergedArrayPath(segments)) {
    const last = ordered[ordered.length - 1]!;
    return last === "default" ? { kind: "default" } : { kind: "layer", layer: last as Exclude<ConfigPathSource, "default"> };
  }
  return { kind: "mixed", sources: ordered };
}

function issuePointerSegments(path: string): string[] | null {
  if (!path.startsWith("/")) return null;
  const out: string[] = [];
  for (const raw of path.slice(1).split("/")) {
    if (raw.length === 0 && path === "/") return [""];
    const decoded = decodePointerSegment(raw);
    if (!decoded.ok) return null;
    out.push(decoded.value);
  }
  return out;
}

function segmentsRelate(issue: readonly string[], target: readonly string[]): boolean {
  const limit = Math.min(issue.length, target.length);
  for (let i = 0; i < limit; i++) {
    const a = issue[i]!;
    const b = target[i]!;
    if (a === "*" || b === "*") continue;
    if (a !== b) return false;
  }
  return true;
}

function schemaStyleDotted(segments: readonly string[]): string {
  return segments.map((segment) => segment.replaceAll("~", "~0").replaceAll("/", "~1")).join(".");
}

function dottedSegmentsMatch(issuePath: string, path: readonly string[]): boolean {
  const issueSegs = issuePath.split(".");
  if (!segmentsRelate(issueSegs, path)) return false;
  if (path.some((s) => s.includes(".") || s.includes("/"))) return issueSegs.length === path.length;
  return true;
}

function issueMatchesPath(issue: ConfigIssue, path: readonly string[]): boolean {
  const issuePath = issue.path;
  if (!issuePath) return false;
  const pointer = issuePointerSegments(issuePath);
  if (pointer) return segmentsRelate(pointer, path);

  const schemaStyle = schemaStyleDotted(path);
  const schemaMatch = issuePath === schemaStyle || issuePath.startsWith(`${schemaStyle}.`) || schemaStyle.startsWith(`${issuePath}.`);
  if (schemaMatch) return path.some((s) => s.includes(".") || s.includes("/")) ? issuePath === schemaStyle : true;

  return dottedSegmentsMatch(issuePath, path);
}

const MAX_ISSUE_TEXT_CHARS = 256;

function boundedText(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max) + "…";
}

function boundedPathText(value: string): string {
  return boundedText(value, 256);
}

function redactDiagnosticText(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gu, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|token|secret|password|credential|authorization)\s*[:=]\s*)([^\s,;"']+)/giu, "$1[redacted]");
}

function issuePathSegments(path: string | undefined): string[] {
  if (!path) return [];
  if (path.startsWith("/")) {
    const segs = issuePointerSegments(path);
    return segs ?? [];
  }
  return path.split(".");
}

function sensitiveIssue(issue: ConfigIssue): boolean {
  return sensitivePath(issuePathSegments(issue.path));
}

function publicIssue(issue: ConfigIssue, redactAll: boolean): ConfigIssue {
  const hideMessage = redactAll || sensitiveIssue(issue);
  const message = hideMessage
    ? "[redacted diagnostic: sensitive path]"
    : boundedText(redactDiagnosticText(issue.message), MAX_ISSUE_TEXT_CHARS);
  return {
    severity: issue.severity,
    ...(issue.code === undefined ? {} : { code: boundedText(issue.code, 128) }),
    ...(issue.path === undefined ? {} : { path: boundedPathText(issue.path) }),
    message,
  };
}

function uniqueIssues(issues: readonly ConfigIssue[], redactAll: boolean): ConfigIssue[] {
  const seen = new Set<string>();
  const result: ConfigIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.severity}:${issue.code ?? ""}:${issue.path ?? ""}:${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(publicIssue(issue, redactAll));
  }
  return result;
}

const TOP_CODE_PREFIX: Readonly<Record<string, string>> = {
  models: "config.models_",
  rules: "config.rules_",
  classifier: "config.classifier_",
  tierPolicies: "config.tier_policy_",
  routingScope: "config.routing_scope_",
  economics: "config.economics_",
};

function issueRelatesToPath(issue: ConfigIssue, path: readonly string[]): boolean {
  if (issueMatchesPath(issue, path)) return true;
  if (issue.path || !path[0]) return false;
  const code = issue.code ?? "";
  const prefix = TOP_CODE_PREFIX[path[0]] ?? `config.${path[0]}_`;
  return code.startsWith(prefix);
}

function withMappedPath(issue: ConfigIssue, path: readonly string[]): ConfigIssue {
  if (issue.path) return issue;
  if (!issueRelatesToPath(issue, path)) return issue;
  return { ...issue, path: path.join(".") };
}

function effectivePathIssues(loaded: ConfigLoadResult, path: readonly string[]): ConfigIssue[] {
  const pathFilter = (issue: ConfigIssue): boolean => issueMatchesPath(issue, path);
  const effective = [
    ...validateEffectiveConfigStructure(loaded.config, { include: pathFilter }),
    ...validateConfig(loaded.config).map((issue) => withMappedPath(issue, path)),
    ...validateTierPolicyConfig(loaded.config).map((issue) => withMappedPath(issue, path)),
  ];
  const timeout = classifierTotalTimeoutIssue(loaded.config);
  if (timeout) effective.push(withMappedPath(timeout, path));
  return effective.filter((issue) => issueRelatesToPath(issue, path));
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
    const report = validateConfigSourceStructureReport(layer.semantic, {
      include: (issue) => issueMatchesPath(issue, path),
    });
    issues.push(...report.issues);
    omitted += Math.max(0, report.total - report.issues.length);
  }
  return { issues, omitted };
}

function relevantIssues(
  loaded: ConfigLoadResult,
  path: readonly string[],
  contributors: ReadonlySet<ConfigPathSource>,
): { readonly issues: ConfigIssue[]; readonly sourceOmitted: number; readonly effectiveErrors: boolean } {
  const effective = effectivePathIssues(loaded, path);
  const source = sourcePathIssues(loaded, path, contributors);
  const redactAll = sensitivePath(path);
  const effectiveIssues = uniqueIssues(effective, redactAll);
  const effectiveErrors = effectiveIssues.some((issue) => issue.severity === "error");
  return {
    issues: uniqueIssues([...effectiveIssues, ...source.issues], redactAll),
    sourceOmitted: source.omitted,
    effectiveErrors,
  };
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
  const raw = typeof input.path === "string" ? input.path : "";
  const overlong = raw.length > MAX_CONFIG_PATH_CHARS;
  const path = overlong ? `(rejected path, ${raw.length} chars)` : boundedPathText(raw);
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
    reason: boundedText(reason, MAX_ISSUE_TEXT_CHARS),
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

function jsonEqual(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(left, right);
}

function stageValue(stage: Stage, segments: readonly string[]): LookupResult {
  return lookupPath(stage.config, segments);
}

function sourceContributes(
  source: SourceDoc | undefined,
  segments: readonly string[],
  previous: LookupResult,
  current: LookupResult,
): boolean {
  if (!source) return true;
  if (lookupPath(source.value, segments).found) return true;
  if (previous.found !== current.found) return true;
  if (!previous.found && !current.found) return false;
  return !jsonEqual(previous.value, current.value);
}

function overriddenPart(contribution: unknown, finalValue: unknown): { readonly value: unknown; readonly fullyOverridden: boolean } {
  if (!isRecord(contribution) || !isRecord(finalValue)) return { value: contribution, fullyOverridden: true };
  const out: Record<string, unknown> = {};
  let any = false;
  let all = true;
  for (const [key, value] of Object.entries(contribution)) {
    if (!Object.hasOwn(finalValue, key) || !jsonEqual((finalValue as Record<string, unknown>)[key], value)) {
      out[key] = value;
      any = true;
    } else {
      all = false;
    }
  }
  if (!any) return { value: contribution, fullyOverridden: false };
  return { value: out, fullyOverridden: all };
}

function reportedOverrideValue(contribution: Contribution, finalLookup: LookupResult, segments: readonly string[]): unknown | undefined {
  if (!contribution.lookup.found) return undefined;
  const current = contribution.lookup.value;
  if (!finalLookup.found || !isRecord(current) || !isRecord(finalLookup.value) || isMergedArrayPath(segments)) return current;
  const part = overriddenPart(current, finalLookup.value);
  if (!part.fullyOverridden && isRecord(part.value) && Object.keys(part.value as Record<string, unknown>).length === 0) return undefined;
  return part.fullyOverridden ? current : part.value;
}

function collectOverrides(
  contributions: readonly Contribution[],
  segments: readonly string[],
  finalLookup: LookupResult,
): OverrideCollection {
  const overrides: ConfigPathOverride[] = [];
  let truncated = false;
  let redacted = false;
  for (let i = 0; i < contributions.length - 1; i++) {
    const contribution = contributions[i]!;
    const reported = reportedOverrideValue(contribution, finalLookup, segments);
    if (reported === undefined) continue;
    const view = valueView(true, reported, segments);
    overrides.push({ layer: contribution.layer, value: view.view });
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

function resolvedInspection(input: InspectConfigPathInput, parsed: { readonly segments: readonly string[]; readonly canonicalPath: string }): ConfigPathInspection {
  const loaded = typeof input.loaded === "function" ? input.loaded() : input.loaded;
  const runtimeInput = typeof input.runtime === "function" ? input.runtime() : input.runtime;
  const { stages, sources } = buildStages(loaded);
  const finalLookup = lookupPath(stages[stages.length - 1]!.config, parsed.segments);
  const contributions = collectContributions(stages, sources, parsed.segments);
  const surviving = finalLookup.found ? survivingSources(contributions, finalLookup, parsed.segments) : [];
  const contributors = new Set<ConfigPathSource>(contributions.map((c) => c.layer));
  const relevant = relevantIssues(loaded, parsed.segments, contributors);
  const origin = finalLookup.found ? originOf(surviving, finalLookup.value, parsed.segments) : { kind: "none" as const };
  const state = pathState(finalLookup.found, relevant.effectiveErrors, origin);
  const value = valueView(finalLookup.found, finalLookup.value, parsed.segments);
  const overrides = collectOverrides(contributions, parsed.segments, finalLookup);
  const visibleIssues = relevant.issues.slice(0, MAX_CONFIG_PATH_ISSUES);
  const omittedIssues = relevant.sourceOmitted + Math.max(0, relevant.issues.length - visibleIssues.length);
  const runtime = runtimeResult(runtimeInput, parsed.segments);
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
    notes: inspectionNotes({ value, overrides, state, loaded, omittedIssues, sourceOmitted: relevant.sourceOmitted, runtime }).slice(0, MAX_CONFIG_PATH_NOTES),
  };
}

/** Inspect one schema-supported path from loaded source layers and runtime state. */
export function inspectConfigPath(input: InspectConfigPathInput): ConfigPathInspection {
  const parsed = parseConfigPath(input.path);
  if (!parsed.ok) return usageResult(input, parsed.reason);
  const schema = resolveConfigSchemaPath(parsed.segments);
  if (!schema.supported) return unsupportedPathResult(parsed.segments, parsed.canonicalPath, schema.reason);
  return resolvedInspection(input, parsed);
}
