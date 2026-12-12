/** Read-only, content-free projection for experimental reliability inspection. */

import {
  validateReliabilityV2State,
  type ReliabilityV2ObservationSummary,
} from "./reliability-v2.ts";
import { isCategoryEvidence, isFailureCategory, isFailureSource } from "./failure-observations.ts";

export interface ReliabilityV2ObservationProjection extends ReliabilityV2ObservationSummary {}

type DataRecord = Record<string, unknown>;

function isDataRecord(value: unknown): value is DataRecord {
  if (typeof value !== "object" || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function plainRecord(value: unknown): DataRecord | undefined {
  return isDataRecord(value) ? value : undefined;
}

function ownValue(record: DataRecord, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function summaryFromRaw(raw: DataRecord, modelKey: string, observedAt: number): ReliabilityV2ObservationProjection | undefined {
  const category: unknown = ownValue(raw, "category");
  const categoryEvidence: unknown = ownValue(raw, "categoryEvidence");
  const source: unknown = ownValue(raw, "source");
  const retryAt: unknown = ownValue(raw, "retryAt");
  if (!isFailureCategory(category) || !isCategoryEvidence(categoryEvidence) || !isFailureSource(source)
    || (retryAt !== undefined && !timestamp(retryAt))) return undefined;
  return Object.freeze({
    modelKey,
    category,
    categoryEvidence,
    observedAt,
    ...(retryAt === undefined ? {} : { retryAt }),
    source,
  });
}

/** Returns the newest still-retained summary per model, without receipt or owner IDs. */
export function projectReliabilityV2Observations(
  stateValue: unknown,
  configValue: unknown,
  now: unknown,
): readonly ReliabilityV2ObservationProjection[] | undefined {
  if (!timestamp(now) || !validateReliabilityV2State(stateValue, configValue)) return undefined;
  const state = stateValue;
  const outcomes = plainRecord(state.settledOutcomes);
  if (!outcomes) return undefined;
  const latest = new Map<string, ReliabilityV2ObservationProjection>();
  for (const id of Object.keys(outcomes)) {
    const outcome = plainRecord(ownValue(outcomes, id));
    if (!outcome) return undefined;
    const expiresAt = ownValue(outcome, "expiresAt");
    const raw = plainRecord(ownValue(outcome, "observation"));
    if (!raw || !timestamp(expiresAt) || expiresAt < now) continue;
    const modelKey = ownValue(raw, "modelKey");
    const observedAt = ownValue(raw, "observedAt");
    if (typeof modelKey !== "string" || !timestamp(observedAt)) return undefined;
    if (observedAt > now) continue;
    const previous = latest.get(modelKey);
    if (previous && previous.observedAt >= observedAt) continue;
    const summary = summaryFromRaw(raw, modelKey, observedAt);
    if (!summary) return undefined;
    latest.set(modelKey, summary);
  }
  return Object.freeze([...latest.values()].sort((left, right) => left.modelKey.localeCompare(right.modelKey)));
}
