import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { stripConfigMetadata } from "../config-schema.ts";
import { CLASSIFIER_BACKEND_IDS } from "../classifier-backends.ts";

import { hasText } from "./report-format.ts";

type InitTheme = ExtensionContext["ui"]["theme"];

function stylePreviewLine(theme: InitTheme, line: string): string {
  const match = /^(\S+(?:\s+\S+)?)(\s{2,})(.*)$/.exec(line);
  if (!match) {
    return line.replace(
      /^(\s+)(global|workspace)(?= \()/,
      (_text, space: string, layer: string) => space + theme.fg("accent", layer),
    );
  }
  const [, label, spacing, rawValue] = match;
  if (label === undefined || spacing === undefined || rawValue === undefined) return line;
  let value = rawValue;
  if (label === "Models") {
    value = value.replace(/\b\d+ working models? found\b/, (count) => theme.fg("success", count));
  }
  if (label === "Lower layers") {
    value = value.replace(/\b(global|workspace)\b/g, (layer) => theme.fg("accent", layer));
  }
  return theme.fg("muted", label) + spacing + value;
}

export function initSummaryPanel(theme: InitTheme, lines: readonly string[]): Box {
  const box = new Box(2, 1, (text) => theme.bg("toolPendingBg", text));
  const [title = "", ...body] = lines;
  const styled = [
    theme.fg("accent", theme.bold(title)),
    theme.fg("dim", "─".repeat(title.length)),
    ...body.map((line) => stylePreviewLine(theme, line)),
  ];
  box.addChild(new Text(styled.join("\n"), 0, 0));
  return box;
}

type Config = Record<string, unknown>;

function isConfig(value: unknown): value is Config {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseConfig(bytes: Uint8Array): Config {
  const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (!isConfig(value)) throw new TypeError("Expected a configuration object");
  return value;
}

function modelPools(config: Config): Config {
  const pools = stripConfigMetadata(config)["models"];
  return Object.fromEntries<unknown>(Object.entries(pools ?? {}));
}

function poolModels(pool: unknown): string[] {
  if (typeof pool === "string") return [pool];
  return Array.isArray(pool) ? pool.filter((key): key is string => typeof key === "string") : [];
}

function memberships(config: Config): Set<string> {
  const pools = modelPools(config);
  return new Set(
    Object.entries(pools).flatMap(([tier, pool]) =>
      poolModels(pool).map((model) => JSON.stringify([tier, model])),
    ),
  );
}

function membershipChanges(from: Set<string>, to: Set<string>): string[] {
  return [...to].filter((key) => !from.has(key)).map((key) => {
    const pair: unknown = JSON.parse(key);
    if (!Array.isArray(pair) || typeof pair[0] !== "string") throw new TypeError("Invalid model membership");
    return pair[0];
  });
}

function tierSummary(pools: Config, added: string[], removed: string[]): string {
  const tiers = [...new Set([...Object.keys(pools), ...removed])];
  if (!tiers.length) return "";
  return `Model tiers  ${tiers
    .map((tier) => {
      const pool = pools[tier];
      const count = typeof pool === "string" ? 1 : Array.isArray(pool) ? pool.length : 0;
      const plus = added.filter((name) => name === tier).length;
      const minus = removed.filter((name) => name === tier).length;
      const delta = [plus ? `+${plus}` : "", minus ? `-${minus}` : ""].filter(Boolean).join(", ");
      return `${tier} ${count}${delta ? ` (${delta})` : ""}`;
    })
    .join(" · ")}`;
}

export function initSaveSummary(
  configBytes: Uint8Array | null,
  nextConfigBytes: Uint8Array,
  probeVerified: Set<string>,
) {
  const before =
    configBytes === null ? {} : parseConfig(configBytes);
  const after = parseConfig(nextConfigBytes);
  const fieldsAdded = Object.keys(after).filter((key) => !Object.hasOwn(before, key));
  const fieldsChanged = Object.keys(before).filter(
    (key) => !isDeepStrictEqual(before[key], after[key]),
  );
  const previous = memberships(before);
  const next = memberships(after);
  const savedPools = modelPools(after);
  const unverifiedSavedCount = Object.values(savedPools)
    .flatMap(poolModels)
    .filter((key) => !probeVerified.has(key)).length;
  return {
    modelTiers: tierSummary(
      savedPools,
      membershipChanges(previous, next),
      membershipChanges(next, previous),
    ),
    fieldsAdded,
    fieldsChanged,
    unverifiedSavedCount,
  };
}

export function initSavePreviewLines(input: {
  sourceLabel: string;
  workingCount: number;
  ranProbe: boolean;
  probeAge: string;
  summary: ReturnType<typeof initSaveSummary>;
  receiptOnly: boolean;
  classifier: string;
  inheritedLines: string[];
  uncategorizedCount: number;
}): string[] {
  const {
    sourceLabel,
    workingCount,
    ranProbe,
    probeAge,
    summary,
    receiptOnly,
    classifier,
    inheritedLines,
    uncategorizedCount,
  } = input;
  const { modelTiers, fieldsAdded, fieldsChanged, unverifiedSavedCount } = summary;
  return [
    "Bifrost · ready to save",
    `Save to      ${sourceLabel}`,
    `Models       ${workingCount} working model${workingCount === 1 ? "" : "s"} found${ranProbe ? "" : ` · cached ${probeAge} ago`}`,
    modelTiers,
    receiptOnly ? "Setup        model-management information will be saved" : "",
    fieldsAdded.length ? `Fields added   ${fieldsAdded.join(", ")}` : "",
    fieldsChanged.length ? `Fields changed   ${fieldsChanged.join(", ")}` : "",
    `Classifier  ${classifier}`,
    ...inheritedLines,
    uncategorizedCount ? `Uncategorized  ${uncategorizedCount}` : "",
    uncategorizedCount ? "Uncategorized models stay out of generated pools." : "",
    unverifiedSavedCount
      ? `${unverifiedSavedCount} saved model tier entries were not verified by this check; handwritten entries are preserved.`
      : "",
  ].filter(Boolean);
}

function hasConfiguredModel(value: string | string[] | undefined): value is string | string[] {
  return Array.isArray(value) || hasText(value);
}

export function initClassifierSummary(
  enabled: boolean,
  detected: { backend: string; auto: boolean },
  configuredModel: string | string[] | undefined,
  detectedModel: string | undefined,
): string {
  if (!enabled) return "off";
  if (detected.backend !== CLASSIFIER_BACKEND_IDS.prompt) {
    return `${detected.backend} (${detected.auto ? "detected" : "configured"})`;
  }
  if (hasConfiguredModel(configuredModel)) return `prompt (${String(configuredModel)}, configured)`;
  if (hasText(detectedModel)) return `prompt (${detectedModel}, detected default)`;
  return "prompt (no eligible model; regex fallback)";
}
