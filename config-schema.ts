// ── Authoritative structural configuration contract ───────────
// The shipped `schema.json` governs which configuration fields exist, what
// types and values they accept, and where inline `description` metadata is
// allowed. This module is the single structural-validation entry point:
// config-load.ts runs it for every source layer (partial mode) and for the
// merged effective configuration (full mode), which covers startup, reload,
// reconciliation, user-facing validation, and the agent check/preview/apply
// paths without duplicating structural rules anywhere else.
//
// Semantic validation stays in config.ts: tier references, fallback cycles,
// classifier constraints, and economic/reliability invariants require context
// a single JSON document does not have. Structural and semantic validation
// complement each other; neither replaces the other.
//
// Deliberately NOT imported by config.ts or router.ts: the resolve-only router
// graph stays free of the schema toolchain, and schema.json is read from the
// installed package root next to this file.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ErrorObject, ValidateFunction } from "ajv";
import { DYNAMIC_CONFIG_MAP_PATHS, type ConfigIssue } from "./config.ts";

// ajv is CommonJS; this project compiles without esModuleInterop, so the
// constructor is loaded through require, which returns the class directly.
type AjvLike = { compile(schema: object): ValidateFunction };
const AjvConstructor = createRequire(import.meta.url)("ajv") as new (options?: object) => AjvLike;

/** One dynamically keyed map nests further user-keyed data below it:
 * `economics.tierOverrides.<tier>` maps admission rule IDs, and a rule ID
 * named "description" is legal in every schema version. Those inner keys are
 * routing data, never metadata, so stripping must not touch them. */
const NESTED_RULE_ID_MAP_PARENTS: readonly string[] = Object.freeze([
  "economics.tierOverrides",
]);

const MAX_SCHEMA_ISSUES = 12;

interface CompiledConfigSchema {
  readonly text: string;
  readonly digest: string;
  readonly schema: Record<string, unknown>;
  /** Merged/effective documents: every root conditional applies. */
  readonly validateEffective: ValidateFunction;
  /** Single source layers: root conditionals marked x-bifrost-effective-only are
   * dropped, because another layer may supply the version they require. */
  readonly validateSourceLayer: ValidateFunction;
}

let compiled: CompiledConfigSchema | undefined;

/**
 * Load schema.json from the installed Bifrost package and compile it once.
 * Both validators share one Ajv instance, so the schema is parsed and compiled
 * a single time per process. Never reaches the network or a dev-only path.
 */
export function compiledConfigSchema(): CompiledConfigSchema {
  if (compiled) return compiled;
  const path = fileURLToPath(new URL("./schema.json", import.meta.url));
  const text = readFileSync(path, "utf-8");
  const schema = JSON.parse(text) as Record<string, unknown>;
  const ajv = new AjvConstructor({ allErrors: true, strict: false });
  const validateEffective = ajv.compile(schema);
  const sourceSchema = { ...schema } as Record<string, unknown>;
  // The partial schema is derived from the authoritative document, not
  // maintained separately: `$id` must not collide, and effective-only
  // conditionals (tagged in schema.json itself) require in-document
  // information that a layered source legitimately receives elsewhere.
  delete sourceSchema["$id"];
  sourceSchema.allOf = (Array.isArray(schema.allOf) ? schema.allOf : [])
    .filter((entry) => !(entry && typeof entry === "object" && (entry as Record<string, unknown>)["x-bifrost-effective-only"] === true));
  const validateSourceLayer = ajv.compile(sourceSchema);
  compiled = Object.freeze({
    text,
    digest: createHash("sha256").update(text, "utf-8").digest("hex"),
    schema: schema as Record<string, unknown>,
    validateEffective,
    validateSourceLayer,
  });
  return compiled;
}

/** Stable content digest of the installed schema, for identity and drift checks. */
export function configSchemaDigest(): string {
  return compiledConfigSchema().digest;
}

export type ConfigSchemaPathResolution =
  | { readonly supported: true }
  | { readonly supported: false; readonly reason: string };

const MAX_SCHEMA_PATH_SEGMENTS = 64;
const MAX_SCHEMA_PATH_STEPS = 512;
const SCHEMA_COMPOSITION_KEYS = ["allOf", "anyOf", "oneOf"] as const;

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function decodedSchemaRefSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~");
  } catch {
    return undefined;
  }
}

function schemaRef(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const segment = decodedSchemaRefSegment(raw);
    if (segment === undefined) return undefined;
    if (!isSchemaObject(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function arrayIndexSegment(segment: string): boolean {
  return /^(0|[1-9]\d*)$/u.test(segment) && Number.isSafeInteger(Number(segment));
}

interface SchemaPathContext {
  readonly root: Record<string, unknown>;
  readonly segments: readonly string[];
  steps: number;
  readonly active: WeakMap<object, Set<number>>;
}

interface SchemaVisitOutcome {
  readonly resolution?: ConfigSchemaPathResolution;
  readonly failure?: ConfigSchemaPathResolution;
}

function unsupportedSchemaPath(reason: string): ConfigSchemaPathResolution {
  return { supported: false, reason };
}

function enterSchemaNode(ctx: SchemaPathContext, node: object, index: number): boolean {
  const activeAt = ctx.active.get(node);
  if (activeAt?.has(index)) return false;
  if (activeAt) activeAt.add(index);
  else ctx.active.set(node, new Set([index]));
  return true;
}

function leaveSchemaNode(ctx: SchemaPathContext, node: object, index: number): void {
  ctx.active.get(node)?.delete(index);
}

function resolveSchemaRefNode(
  ctx: SchemaPathContext,
  node: Record<string, unknown>,
  index: number,
): ConfigSchemaPathResolution | undefined {
  if (typeof node.$ref !== "string") return undefined;
  const target = schemaRef(ctx.root, node.$ref);
  if (target === undefined) {
    return unsupportedSchemaPath(`The installed schema reference "${node.$ref}" could not be resolved.`);
  }
  return visitSchemaNode(ctx, target, index);
}

function schemaCompositionCandidates(node: Record<string, unknown>): unknown[] {
  const candidates: unknown[] = [];
  for (const key of SCHEMA_COMPOSITION_KEYS) {
    const branches = node[key];
    if (Array.isArray(branches)) candidates.push(...branches);
  }
  if (node.then && typeof node.then === "object") candidates.push(node.then);
  if (node.else && typeof node.else === "object") candidates.push(node.else);
  return candidates;
}

function visitSchemaCandidates(
  ctx: SchemaPathContext,
  candidates: readonly unknown[],
  index: number,
): SchemaVisitOutcome {
  let failure: ConfigSchemaPathResolution | undefined;
  for (const candidate of candidates) {
    const result = visitSchemaNode(ctx, candidate, index);
    if (result.supported) return { resolution: result };
    failure ??= result;
  }
  return failure ? { failure } : {};
}

function resolveSchemaComposition(
  ctx: SchemaPathContext,
  node: Record<string, unknown>,
  index: number,
): SchemaVisitOutcome {
  const candidates = schemaCompositionCandidates(node);
  if (candidates.length === 0) return {};
  return visitSchemaCandidates(ctx, candidates, index);
}

function resolveSchemaArrayChild(
  ctx: SchemaPathContext,
  node: Record<string, unknown>,
  segment: string,
  index: number,
): ConfigSchemaPathResolution {
  if (!arrayIndexSegment(segment)) {
    return unsupportedSchemaPath(`Configuration path segment "${segment}" is not a valid array index.`);
  }
  if (node.items === true) return { supported: true };
  if (isSchemaObject(node.items)) return visitSchemaNode(ctx, node.items, index + 1);
  return unsupportedSchemaPath(`Array path segment "${segment}" has no supported item schema.`);
}

function resolveSchemaChild(
  ctx: SchemaPathContext,
  node: Record<string, unknown>,
  segment: string,
  index: number,
): ConfigSchemaPathResolution | undefined {
  if (node.type === "array" || node.items !== undefined) {
    return resolveSchemaArrayChild(ctx, node, segment, index);
  }
  const properties = node.properties;
  if (isSchemaObject(properties) && Object.hasOwn(properties, segment)) {
    return visitSchemaNode(ctx, properties[segment], index + 1);
  }
  const additional = node.additionalProperties;
  if (additional === true) return { supported: true };
  if (isSchemaObject(additional)) return visitSchemaNode(ctx, additional, index + 1);
  return undefined;
}

function unsupportedSchemaReason(
  failure: ConfigSchemaPathResolution | undefined,
  node: Record<string, unknown>,
  segments: readonly string[],
  index: number,
): string {
  if (failure && !failure.supported && !Object.hasOwn(node, "properties")) return failure.reason;
  return `Unsupported configuration path segment "${segments[index]}" at "${segments.slice(0, index + 1).join(".")}".`;
}

function resolveSchemaNode(
  ctx: SchemaPathContext,
  node: Record<string, unknown>,
  index: number,
): ConfigSchemaPathResolution {
  const ref = resolveSchemaRefNode(ctx, node, index);
  if (ref) return ref;
  const composition = resolveSchemaComposition(ctx, node, index);
  if (composition.resolution) return composition.resolution;
  const segment = ctx.segments[index]!;
  const direct = resolveSchemaChild(ctx, node, segment, index);
  if (direct) return direct;
  return unsupportedSchemaPath(unsupportedSchemaReason(composition.failure, node, ctx.segments, index));
}

function visitSchemaNode(
  ctx: SchemaPathContext,
  raw: unknown,
  index: number,
): ConfigSchemaPathResolution {
  if (++ctx.steps > MAX_SCHEMA_PATH_STEPS) {
    return unsupportedSchemaPath("The schema path could not be resolved within its bounded traversal limit.");
  }
  if (index >= ctx.segments.length) return { supported: true };
  if (!isSchemaObject(raw)) {
    return unsupportedSchemaPath(`Configuration path segment "${ctx.segments[index]}" is not supported by the installed schema.`);
  }
  if (!enterSchemaNode(ctx, raw, index)) {
    return unsupportedSchemaPath("The configuration schema path is cyclic.");
  }
  try {
    return resolveSchemaNode(ctx, raw, index);
  } finally {
    leaveSchemaNode(ctx, raw, index);
  }
}

/**
 * Decide whether schema.json supports a static or dynamically keyed path.
 * This answers structural support only; whether a value is present, valid, or
 * inherited is decided by the loader and validators that own those facts.
 */
export function resolveConfigSchemaPath(segments: readonly string[]): ConfigSchemaPathResolution {
  if (segments.length === 0) return { supported: false, reason: "A configuration path must contain at least one segment." };
  if (segments.length > MAX_SCHEMA_PATH_SEGMENTS) {
    return { supported: false, reason: `A configuration path may contain at most ${MAX_SCHEMA_PATH_SEGMENTS} segments.` };
  }
  const root = compiledConfigSchema().schema;
  const ctx: SchemaPathContext = { root, segments, steps: 0, active: new WeakMap() };
  return visitSchemaNode(ctx, root, 0);
}

function dottedPath(instancePath: string): string {
  return instancePath ? instancePath.slice(1).replaceAll("/", ".") : "";
}

function pathSuffix(keyword: string, params: Record<string, unknown>, parent: string): string {
  const key = keyword === "additionalProperties" ? params.additionalProperty
    : keyword === "required" ? params.missingProperty
      : undefined;
  if (typeof key !== "string") return parent;
  return parent ? `${parent}.${key}` : key;
}

function issueFor(error: ErrorObject): ConfigIssue {
  const parent = dottedPath(error.instancePath);
  const path = pathSuffix(error.keyword, error.params as Record<string, unknown>, parent);
  const at = path ? ` at "${path}"` : "";
  const base = { severity: "error" as const, path: path || undefined };
  switch (error.keyword) {
    case "additionalProperties": {
      return { ...base, code: "config.schema_unsupported_field", message: `Unsupported configuration field "${path}". Check the shipped schema.json for supported fields.` };
    }
    case "required": {
      const property = String((error.params as Record<string, unknown>).missingProperty);
      return { ...base, code: "config.schema_missing_field", message: `Missing required configuration field "${property}"${parent ? ` inside "${parent}"` : ""}.` };
    }
    case "enum": {
      const values = ((error.params as Record<string, unknown>).allowedValues ?? []) as unknown[];
      return { ...base, code: "config.schema_enum", message: `Invalid value${at}; allowed values are ${values.map((value) => JSON.stringify(value)).join(", ")}.` };
    }
    case "const": {
      const value = (error.params as Record<string, unknown>).allowedValue;
      return { ...base, code: "config.schema_const", message: `Invalid value${at}; it must be ${JSON.stringify(value)}.` };
    }
    case "type": {
      const type = String((error.params as Record<string, unknown>).type);
      return { ...base, code: "config.schema_type", message: `Invalid type${at}; expected ${type}.` };
    }
    default:
      return { ...base, code: `config.schema_${error.keyword}`, message: `Invalid configuration${at}: ${error.message ?? "fails a schema constraint"}.` };
  }
}

export interface ConfigSchemaIssueReport {
  readonly issues: readonly ConfigIssue[];
  readonly total: number;
}

function fallbackSchemaIssue(): ConfigSchemaIssueReport {
  return {
    issues: [{
      severity: "error",
      code: "config.schema_invalid",
      message: "The configuration does not match the installed Bifrost schema.",
    }],
    total: 1,
  };
}

function collectSchemaIssues(
  validate: ValidateFunction,
  include?: (issue: ConfigIssue) => boolean,
): ConfigSchemaIssueReport {
  const issues: ConfigIssue[] = [];
  let total = 0;
  for (const error of validate.errors ?? []) {
    if (error.keyword === "if") continue;
    const issue = issueFor(error);
    if (include && !include(issue)) continue;
    total++;
    if (issues.length < MAX_SCHEMA_ISSUES) issues.push(issue);
  }
  return { issues, total };
}

function issuesReportOf(
  validate: ValidateFunction,
  document: unknown,
  include?: (issue: ConfigIssue) => boolean,
): ConfigSchemaIssueReport {
  if (validate(document)) return { issues: [], total: 0 };
  const report = collectSchemaIssues(validate, include);
  if (report.total > 0) return report;
  return include ? { issues: [], total: 0 } : fallbackSchemaIssue();
}

function issuesOf(
  validate: ValidateFunction,
  document: unknown,
  include?: (issue: ConfigIssue) => boolean,
): ConfigIssue[] {
  return [...issuesReportOf(validate, document, include).issues];
}

export function validateConfigSourceStructureReport(
  source: unknown,
  options?: { readonly include?: (issue: ConfigIssue) => boolean },
): ConfigSchemaIssueReport {
  return issuesReportOf(compiledConfigSchema().validateSourceLayer, source, options?.include);
}

/**
 * Structural validation for one source layer. Root conditionals that require
 * in-document information supplied by another layer (for example a
 * tierPolicies layer that relies on a schemaVersion declared elsewhere) are
 * not enforced here; they are enforced on the merged configuration.
 */
export function validateConfigSourceStructure(
  source: unknown,
  options?: { readonly include?: (issue: ConfigIssue) => boolean },
): ConfigIssue[] {
  return issuesOf(compiledConfigSchema().validateSourceLayer, source, options?.include);
}

/**
 * Structural validation for a merged/effective configuration, where every
 * root conditional (including version requirements) applies.
 */
export function validateEffectiveConfigStructure(
  config: unknown,
  options?: { readonly include?: (issue: ConfigIssue) => boolean },
): ConfigIssue[] {
  return issuesOf(compiledConfigSchema().validateEffective, config, options?.include);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}


/**
 * Remove inline `description` metadata from a structurally validated source,
 * producing the runtime-semantic view that merges into the effective
 * configuration. Central on purpose: no routing subsystem ever sees a
 * `description` key it could mistake for a tier, strategy, or policy.
 *
 * Under schemaVersion 3, `description` inside dynamically keyed maps is
 * reserved metadata and is stripped. Under versions 1 and 2 those keys keep
 * their original user-defined meaning (for example a tier named
 * "description") and are preserved as routing data. Keys one level below
 * `economics.tierOverrides` are admission rule IDs in every version and are
 * always preserved.
 */
export function stripConfigMetadata(source: Record<string, unknown>): Record<string, unknown> {
  const version = typeof source.schemaVersion === "number" ? source.schemaVersion : 1;
  const walk = (value: unknown, path: string, inRuleIdMap: boolean): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${path}[${index}]`, inRuleIdMap));
    if (!isPlainRecord(value)) return value;
    const result: Record<string, unknown> = {};
    // Descending into a tier of `economics.tierOverrides` lands in its
    // rule-ID map; the tier itself is still a key of the reserved map.
    const childrenAreRuleIds = NESTED_RULE_ID_MAP_PARENTS.includes(path);
    for (const [key, entry] of Object.entries(value)) {
      if (key === "description" && typeof entry === "string" && !inRuleIdMap && !(version < 3 && DYNAMIC_CONFIG_MAP_PATHS.includes(path))) continue;
      Object.defineProperty(result, key, { value: walk(entry, path ? `${path}.${key}` : key, childrenAreRuleIds), enumerable: true, writable: true, configurable: true });
    }
    return result;
  };
  return walk(source, "", false) as Record<string, unknown>;
}
