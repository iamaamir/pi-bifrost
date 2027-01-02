// Bounded same-path occurrence matcher for complete diagnostic payloads.
//
// Qualification source: the accepted matcher from #594 comments 7676460133 /
// 7676578588, reused with its fixtures and fault controls (tests/ts-ratchet.test.mjs).
// Contract: same path only (no rename/move/copy credit); unchanged blobs map
// by identity; changed blobs map through a bounded exact line diff whose
// unchanged run must contain the whole span under a unique ±2-line anchor;
// code, category, full message and every related location must match exactly;
// baseline occurrences are consumed one-to-one. Anything unmapped or ambiguous
// is new debt; structural caps fail closed. Mutation flags (test-only fault
// controls) default off and are never set by the judge CLI.
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_LIMITS = Object.freeze({
  maxFileBytes: 4 * 1024 * 1024,
  maxLines: 200_000,
  maxEdits: 4_000,
  maxFiles: 4_000,
  maxRecords: 200_000,
  anchorRadiusLines: 2,
  maxAnchorChars: 4_096,
  maxRelated: 64,
});

function lineIndexAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// utf8 decoding gives UTF-16 code-unit offsets (tsc); latin1 keeps one char
// per byte for byte-oriented analyzers.
function decodeSource(full, mode) {
  return fs.readFileSync(full, mode === "bytes" ? "latin1" : "utf8");
}

function loadSource(root, rel, mode, limits, counters) {
  const full = path.join(root, rel);
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    return { error: "missing" };
  }
  if (!stat.isFile()) return { error: "not-a-file" };
  if (stat.size > limits.maxFileBytes) return { error: "file-too-large" };
  let text;
  try {
    text = decodeSource(full, mode);
  } catch {
    return { error: "missing" };
  }
  counters.sourceBytes += Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  if (lines.length > limits.maxLines) return { error: "line-cap" };
  return indexSource(text, lines);
}

function indexSource(text, lines) {
  const starts = Array.from({ length: lines.length });
  let offset = 0;
  const counts = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    starts[i] = offset;
    offset += lines[i].length + (i < lines.length - 1 ? 1 : 0);
    counts.set(lines[i], (counts.get(lines[i]) ?? 0) + 1);
  }
  return { text, lines, starts, counts, windowCache: new Map() };
}

class Sources {
  constructor(root, mode, limits, counters) {
    this.root = root;
    this.mode = mode;
    this.limits = limits;
    this.counters = counters;
    this.cache = new Map();
  }

  get(rel) {
    if (this.cache.has(rel)) return this.cache.get(rel);
    const value = this.cache.size >= this.limits.maxFiles
      ? { error: "file-cap" }
      : loadSource(this.root, rel, this.mode, this.limits, this.counters);
    this.cache.set(rel, value);
    return value;
  }

  windowRange(src, from, to) {
    let text = "";
    for (let i = from; i <= to; i += 1) {
      text += (i > from ? "\n" : "") + src.lines[i];
      if (text.length > this.limits.maxAnchorChars) return null;
    }
    return text;
  }

  countWindow(src, text) {
    if (text === null) return 0;
    let count = 0;
    for (let i = 0; i < src.lines.length; i += 1) {
      if (windowMatchesAt(src, i, text, this.limits.maxAnchorChars)) count += 1;
    }
    return count;
  }
}

function windowMatchesAt(src, at, text, maxAnchorChars) {
  const breakAt = text.indexOf("\n");
  const first = text.slice(0, breakAt === -1 ? text.length : breakAt);
  if (src.lines[at] !== first) return false;
  let probe = "";
  for (let j = at; j < src.lines.length; j += 1) {
    probe += (j > at ? "\n" : "") + src.lines[j];
    if (probe.length > maxAnchorChars) return false;
    if (probe === text) return true;
    if (!text.startsWith(probe)) return false;
  }
  return false;
}

// Bounded Myers line diff. Returns unchanged runs or null when the edit
// bound is exceeded.
function myersStartX(v, k, d) {
  const down = v.get(k + 1) ?? -Infinity;
  const right = v.get(k - 1) ?? -Infinity;
  if (k === -d || (k !== d && right < down)) return v.get(k + 1) ?? 0;
  return (v.get(k - 1) ?? 0) + 1;
}

function myersAdvance(a, b, x, y) {
  while (x < a.length && y < b.length && a[x] === b[y]) { x += 1; y += 1; }
  return [x, y];
}

function myersStep(v, k, d, a, b, counters) {
  const x0 = myersStartX(v, k, d);
  const [x, y] = myersAdvance(a, b, x0, x0 - k);
  v.set(k, x);
  counters.diffSteps += 1;
  return x >= a.length && y >= b.length;
}

function myersTrace(a, b, maxEdits, counters) {
  const maxD = Math.min(a.length + b.length, maxEdits);
  const v = new Map([[1, 0]]);
  const trace = [];
  for (let d = 0; d <= maxD; d += 1) {
    trace.push(new Map(v));
    let solved = false;
    for (let k = -d; k <= d; k += 2) {
      if (myersStep(v, k, d, a, b, counters)) solved = true;
    }
    if (solved) return trace;
  }
  return null;
}

function backtrackMatches(n, m, trace) {
  const matches = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const tape = trace[d];
    const k = x - y;
    const down = tape.get(k + 1) ?? -Infinity;
    const right = tape.get(k - 1) ?? -Infinity;
    const prevK = k === -d || (k !== d && right < down) ? k + 1 : k - 1;
    const prevX = tape.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      matches.push([x - 1, y - 1]);
      x -= 1;
      y -= 1;
    }
    x = prevX;
    y = prevY;
  }
  matches.reverse();
  return matches;
}

function runsFromMatches(matches) {
  const runs = [];
  let i = 0;
  while (i < matches.length) {
    const [baseStart, candStart] = matches[i];
    let length = 1;
    let j = i + 1;
    while (
      j < matches.length &&
      matches[j][0] === matches[j - 1][0] + 1 &&
      matches[j][1] === matches[j - 1][1] + 1
    ) {
      length += 1;
      j += 1;
    }
    runs.push({ baseStart, candStart, length });
    i = j;
  }
  return runs;
}

function diffLines(a, b, maxEdits, counters) {
  const trace = myersTrace(a, b, maxEdits, counters);
  if (!trace) return null;
  const runs = runsFromMatches(backtrackMatches(a.length, b.length, trace));
  counters.diffRuns += runs.length;
  return runs;
}

class DiffCache {
  constructor(base, cand, limits, counters) {
    this.base = base;
    this.cand = cand;
    this.limits = limits;
    this.counters = counters;
    this.cache = new Map();
  }

  runs(rel) {
    if (this.cache.has(rel)) return this.cache.get(rel);
    const base = this.base.get(rel);
    const cand = this.cand.get(rel);
    let value;
    if (!base || base.error || !cand || cand.error) value = { error: "no-source" };
    else if (base.text === cand.text) value = { identical: true };
    else {
      const runs = diffLines(base.lines, cand.lines, this.limits.maxEdits, this.counters);
      value = runs ? { runs } : { error: "diff-bound" };
    }
    this.cache.set(rel, value);
    return value;
  }
}

function normalizeRoot(value, roots) {
  if (typeof value !== "string") return value;
  let out = value;
  for (const root of roots) out = out.split(root).join("<ROOT>");
  return out;
}

function checkAnchor(rel, start, length, sources, diff, opts) {
  const cand = sources.cand.get(rel);
  const base = sources.base.get(rel);
  const si = lineIndexAt(cand.starts, start);
  const last = length === 0 ? si : lineIndexAt(cand.starts, start + length - 1);
  const run = diff.runs.find((r) => r.candStart <= si && last < r.candStart + r.length);
  if (!run) return { ok: false, reason: "changed-region" };
  const baseLine = run.baseStart + (si - run.candStart);
  const mappedStart = base.starts[baseLine] + (start - cand.starts[si]);
  if (length > 0 && cand.text.slice(start, start + length) !== base.text.slice(mappedStart, mappedStart + length)) {
    return { ok: false, reason: "content-mismatch" };
  }
  if (!opts.noAnchor && !anchorIsUnique(rel, si, last, run, sources, opts)) {
    return { ok: false, reason: "ambiguous-anchor" };
  }
  if (!opts.noAnchor) opts.counters.anchorChecks += 1;
  return { ok: true, start: mappedStart, length };
}

function anchorIsUnique(rel, si, last, run, sources, opts) {
  const radius = opts.limits.anchorRadiusLines;
  const from = Math.max(run.candStart, si - radius);
  const to = Math.min(run.candStart + run.length - 1, last + radius);
  const window = sources.cand.windowRange(sources.cand.get(rel), from, to);
  if (window === null) return false;
  return sources.cand.countWindow(sources.cand.get(rel), window) === 1
    && sources.base.countWindow(sources.base.get(rel), window) === 1;
}

function spanSourceError(rel, start, length, sources) {
  const cand = sources.cand.get(rel);
  if (!cand || cand.error) return `candidate-${cand?.error ?? "missing"}`;
  if (start + length > cand.text.length) return "out-of-bounds";
  const base = sources.base.get(rel);
  if (!base || base.error) return `baseline-${base?.error ?? "missing"}`;
  return null;
}

function mapSpan(rel, start, length, sources, diffs, opts) {
  if (rel === null || rel === undefined) return { ok: true, global: true };
  if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0) {
    return { ok: false, reason: "invalid-span" };
  }
  const sourceError = spanSourceError(rel, start, length, sources);
  if (sourceError) return { ok: false, reason: sourceError };
  const diff = diffs.runs(rel);
  if (diff.error) return { ok: false, reason: diff.error };
  if (diff.identical) return { ok: true, start, length };
  return checkAnchor(rel, start, length, sources, diff, opts);
}

function payloadKey(record, roots, noPayload) {
  if (noPayload) return JSON.stringify([record.code]);
  return JSON.stringify([
    record.code,
    record.category,
    normalizeRoot(record.message, roots),
    (record.related ?? []).map((r) => [
      r.code,
      r.category,
      normalizeRoot(r.message, roots),
      r.file ?? null,
    ]),
  ]);
}

function spansEqual(record, mapped) {
  return record.start === mapped.start && record.length === mapped.length;
}

function bucketize(baseRecords, roots, noPayload) {
  const buckets = new Map();
  const globalBuckets = new Map();
  const push = (map, key, entry) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  };
  for (let i = 0; i < baseRecords.length; i += 1) {
    const record = baseRecords[i];
    const entry = { record, index: i };
    if (record.file === null || record.file === undefined) {
      push(globalBuckets, payloadKey(record, roots, noPayload), entry);
    } else {
      push(buckets, `${record.file}\u0000${payloadKey(record, roots, noPayload)}`, entry);
    }
  }
  return { buckets, globalBuckets };
}

function compareText(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareCandidateRecords(a, b) {
  const byFile = compareText(a.record.file ?? "", b.record.file ?? "");
  if (byFile !== 0) return byFile;
  const byStart = (a.record.start ?? -1) - (b.record.start ?? -1);
  if (byStart !== 0) return byStart;
  const byCode = a.record.code - b.record.code;
  if (byCode !== 0) return byCode;
  return compareText(String(a.record.message), String(b.record.message));
}

function candidateOrder(candRecords) {
  return candRecords
    .map((record, index) => ({ record, index }))
    .sort(compareCandidateRecords);
}

function noteNew(ctx, record, reason) {
  ctx.reasons.set(reason, (ctx.reasons.get(reason) ?? 0) + 1);
  if (!ctx.details) return;
  ctx.detailRows.push({
    file: record.file ?? null, start: record.start ?? null, code: record.code,
    message: String(normalizeRoot(record.message, ctx.roots)).slice(0, 140), reason,
  });
}

function consume(ctx, hit) {
  if (!ctx.noConsume) ctx.consumed.add(hit.index);
}

function matchGlobal(record, ctx) {
  const pool = ctx.globalBuckets.get(payloadKey(record, ctx.roots, ctx.noPayload)) ?? [];
  const hit = pool.find((entry) => !(!ctx.noConsume && ctx.consumed.has(entry.index)));
  if (!hit) {
    noteNew(ctx, record, "unmapped-global");
    return false;
  }
  consume(ctx, hit);
  return true;
}

function mapRelated(record, ctx) {
  if ((record.related ?? []).length > ctx.limits.maxRelated) return { reason: "related-cap" };
  const mapped = [];
  for (const rel of record.related ?? []) {
    const result = mapSpan(rel.file, rel.start, rel.length, ctx.sources, ctx.diffs, ctx.opts);
    if (!result.ok) return { reason: `related-${result.reason}` };
    mapped.push(result);
  }
  return { mapped };
}

function findHit(pool, ctx, primary, relatedMapped) {
  return pool.find((entry) => {
    if (!ctx.noConsume && ctx.consumed.has(entry.index)) return false;
    if (!spansEqual(entry.record, primary)) return false;
    if (ctx.noPayload) return true;
    const rel = entry.record.related ?? [];
    if (rel.length !== relatedMapped.length) return false;
    return rel.every((r, i) => spansEqual(r, relatedMapped[i]));
  });
}

function matchFile(record, ctx) {
  const primary = mapSpan(record.file, record.start, record.length, ctx.sources, ctx.diffs, ctx.opts);
  if (!primary.ok) {
    noteNew(ctx, record, primary.reason);
    return false;
  }
  const related = mapRelated(record, ctx);
  if (related.reason) {
    noteNew(ctx, record, related.reason);
    return false;
  }
  const key = `${record.file}\u0000${payloadKey(record, ctx.roots, ctx.noPayload)}`;
  const hit = findHit(ctx.buckets.get(key) ?? [], ctx, primary, related.mapped);
  if (!hit) {
    noteNew(ctx, record, "no-anchored-baseline");
    return false;
  }
  consume(ctx, hit);
  return true;
}

export function matchPair({ baseRecords, candRecords, baseRoot, candRoot, mode = "utf16", limits = DEFAULT_LIMITS, noAnchor = false, noConsume = false, noPayload = false, details = false }) {
  if (baseRecords.length > limits.maxRecords || candRecords.length > limits.maxRecords) {
    return { fatal: "record-cap", limits };
  }
  const counters = { sourceBytes: 0, diffSteps: 0, diffRuns: 0, anchorChecks: 0 };
  const sources = {
    base: new Sources(baseRoot, mode, limits, counters),
    cand: new Sources(candRoot, mode, limits, counters),
  };
  const roots = [baseRoot, candRoot, fs.realpathSync(baseRoot), fs.realpathSync(candRoot)];
  const { buckets, globalBuckets } = bucketize(baseRecords, roots, noPayload);
  const ctx = {
    sources,
    diffs: new DiffCache(sources.base, sources.cand, limits, counters),
    opts: { noAnchor, counters, limits },
    roots, buckets, globalBuckets,
    consumed: new Set(), reasons: new Map(), detailRows: [],
    limits, noConsume, noPayload, details,
  };
  let matched = 0;
  let newCount = 0;
  for (const { record } of candidateOrder(candRecords)) {
    const isGlobal = record.file === null || record.file === undefined;
    if (isGlobal ? matchGlobal(record, ctx) : matchFile(record, ctx)) matched += 1;
    else newCount += 1;
  }
  const removed = baseRecords.length - matched;
  return {
    baseline: baseRecords.length,
    candidate: candRecords.length,
    matched,
    removed,
    new: newCount,
    identity: {
      baselineIsMatchedPlusRemoved: matched + removed === baseRecords.length,
      candidateIsMatchedPlusNew: matched + newCount === candRecords.length,
    },
    newReasons: Object.fromEntries([...ctx.reasons].sort((a, b) => b[1] - a[1])),
    newDetails: details ? ctx.detailRows : undefined,
    counters,
  };
}
