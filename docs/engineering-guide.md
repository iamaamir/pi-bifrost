# Engineering guidance

**Audience:** Developers, implementation agents and reviewers.

Write code that makes correctness apparent. Optimize for the lifetime cost of
understanding, verifying, debugging and changing the system.

This guide explains the engineering principles in [AGENTS.md](../AGENTS.md).
It is inspired by John Carmack's emphasis on local reasoning and the safety,
performance and simplicity goals of TigerStyle. It is not a claim that either
prescribes every technique below.

Accepted ADRs, product boundaries, module ownership, the
[coverage contract](testing-coverage.md), [developer tooling](dev-tooling.md)
and [agent governance](agent-governance.md) retain their authority. This guide
adds no approval gate, tool, threshold, migration authority or product feature.

## Decision procedure

1. Identify the actual requirement, responsible owner, callers, invariants and
   observable behavior.
2. Compare no change, removal, existing or native mechanisms, and new code.
3. Choose the simplest sufficient solution. Keep effects and data flow explicit.
4. Justify material additional state, indirection, copying or abstractions.
5. Verify the affected behavior and contracts using the existing coverage rules.

Prefer cohesive code over fragmented code, not inlining at all costs. Prefer
explicit data flow over shared mutable state, not immutability at all costs.
Never remove validation or lifecycle checks merely to shorten code.

## Source audit and examples

Source baseline: [730ec47961d0effa8a6a211fc43d8326e39512fd](https://github.com/iamaamir/pi-bifrost/tree/730ec47961d0effa8a6a211fc43d8326e39512fd).

The initial audit inspected representative functions in nine production files
via GitHub at that revision. The examples are adapted excerpts or illustrative
counterexamples, not drop-in replacements. They identify good existing
decisions, possible simplifications and necessary complexity. They do not
establish defects, runtime behavior, performance regressions or exhaustive
repository coverage. No runtime tests or benchmarks were executed for this audit.
Do not refactor these locations solely because they appear here.

### E01. Represent distinct outcomes with precise types

Source: [classification-pipeline.ts](../classification-pipeline.ts),
ClassificationResult, lines 69–72.

Avoid (illustrative):

~~~typescript
type Result = {
  kind: string;
  tier?: string;
  source?: string;
};
~~~

Prefer (simplified existing shape):

~~~typescript
type Result =
  | { kind: "classified"; tier: string; source: ClassificationSource }
  | { kind: "fallback"; tier: string }
  | { kind: "unclassified" };
~~~

Reason: narrowing makes required facts explicit. An unclassified result has
no tier to consume. Keep real metadata and readonly contracts.

Exception: an external wire format may need optional fields. Validate and
convert it at its trust boundary.

Verify: type checking and behavioral cases for each outcome, including no tier.

### E02. Make dependencies and authority explicit

Source: [router.ts](../router.ts), createRouterWithRuleCompiler, lines 684–698.

Avoid (illustrative):

~~~typescript
function createRouter() {
  const config = readHostConfiguration();
  return buildRouter(config, currentRegistry);
}
~~~

Prefer (adapted):

~~~typescript
const normalized = normalizeSnapshot(snapshot);
const registry = buildRegistry(normalized.registry);
const classifier = createClassifier(normalized.config, capturedOptions);
~~~

Reason: explicit snapshots and options permit local reasoning and independent
execution. Keep the resolve-only SDK separate from Pi effects.

Exception: a host adapter may read its own host state. Do not push that effect
into reusable policy or create generic ports without a concrete need.

Verify: existing SDK boundary, package and host integration tests as applicable.

### E03. Derive facts at the read boundary

Source: [runtime-dimout-observation.ts](../runtime-dimout-observation.ts),
reportObservation, lines 82–91.

Avoid (illustrative): maintain an extra mutable freshness flag in the record
and rely on every caller to refresh it.

Prefer (adapted):

~~~typescript
const evidence = latest.evidence;
const fresh = evidence
  && now >= evidence.evaluatedAt
  && now < evidence.validUntil;
const validity = fresh
  ? "within_evidence_deadline"
  : "expired_or_unverified";
~~~

Reason: time-dependent validity is derived from the evidence and current time.
Keep canonical identities in state; escape identifiers at the presentation
boundary.

Exception: preserve an intentionally captured historical snapshot when its
contract requires historical validity rather than current validity.

Verify: exact deadline, missing evidence, time before observation, and output
escaping through affected diagnostics.

### E04. Local mutation can be simpler than persistent copying

Source: [runtime-allowance-composition.ts](../runtime-allowance-composition.ts),
extendRuntimeSources, lines 15–23.

Avoid (illustrative):

~~~typescript
let sources = [...policy.sources];
for (const source of additions) {
  sources = [...sources, source];
}
~~~

Prefer (adapted existing pattern):

~~~typescript
const sources = [...policy.sources];
for (const scopeRef of allowanceScopes(dimout)) {
  if (!canRegisterRuntimeSource(policy, sources, scopeRef, binding.provider)) continue;
  const id = unusedRuntimeSourceId(sources);
  sources.push(runtimeEconomicSource({ id, scopeRef, authority: "declared" }, binding));
}
~~~

Reason: one private working collection avoids repeated copying. The actual
implementation returns the original policy when unchanged and freezes the new
result when needed. The evolving list participates in eligibility and ID
selection; preserve that dependency.

Exception: do not mutate caller-owned snapshots or expose intermediate state.

Verify: source eligibility, unique IDs, unchanged identity and no input mutation.

### E05. Make complete outcomes apparent

Source: [ui/preview-report.ts](../ui/preview-report.ts), dimoutTraceLine,
lines 271–278.

Avoid (illustrative): build a mutable message across separate conditionals
that require the reader to track which fragments were added.

Prefer (adapted):

~~~typescript
if (dimout.status === "neutral") {
  return `Dimout: not applied (${dimout.reason.replaceAll("_", " ")})`;
}
const count = dimout.alternativeCount ?? 0;
const alternatives = `${count} eligible alternative${count === 1 ? "" : "s"}`;
return dimout.status === "would_prefer"
  ? `Dimout: pressure reached; ${alternatives}; observe leaves selection unchanged`
  : `Dimout: pressure reached; selection pool limited to ${alternatives}`;
~~~

Reason: each outcome is visible at its return. Preserve the distinction between
observe and active selection.

Exception: a local list is suitable for a variable-length report. Do not
replace a clear loop with a complicated expression.

Verify: exact output for neutral, observe and active outcomes, including counts.

### E06. Keep meaningful ownership abstractions

Source: [runtime-allowance-composition.ts](../runtime-allowance-composition.ts),
publishDimoutRuntimeEvidence, lines 26–40.

Avoid (illustrative): calculate allowance continuity separately in the
consumer and bypass Economics publication.

Prefer (adapted):

~~~typescript
let next = snapshot;
for (const source of sources) {
  const result = publishReportedAllowance(next, policy, source, windows, observedAt);
  if (!result.accepted) return { ...result, snapshot };
  next = result.snapshot;
}
~~~

Reason: the publication contract belongs to Economics. The loop makes staged
updates explicit and returns the original snapshot on rejection. Preserve all
existing eligibility and consumer checks around this excerpt.

Exception: limited duplicated formatting is acceptable. Duplicated policy,
transaction semantics or state authority is not.

Verify: a later source rejection does not expose earlier staged updates;
successful publication preserves continuity and ownership.

### E07. Use native cancellation and keep cleanup adjacent

Source: [ui/probe-progress.ts](../ui/probe-progress.ts),
withProgressCancellation, lines 112–130.

Avoid (illustrative): maintain a second cancellation flag and poll it while
the host already supplies an AbortSignal.

Prefer (excerpt):

~~~typescript
const controller = new AbortController();
const signal = ctx.signal
  ? AbortSignal.any([ctx.signal, controller.signal])
  : controller.signal;
// Install the existing terminal-input handler.
try {
  return await run(signal, true);
} finally {
  unsubscribe();
}
~~~

Reason: the host and local cancel action share a native signal; cleanup has
one obvious owner. Preserve non-TUI behavior and the actual input handler.

Exception: native cancellation may not guarantee settlement. A bounded
adapter may be necessary when a dependency ignores cancellation.

Verify: normal completion, Escape, host abort, rejection and listener cleanup
through the affected boundary.

### E08. Preserve necessary lifecycle state

Source: [registry-refresh.ts](../registry-refresh.ts),
waitForRegistryRefresh, lines 40–74.

Avoid (illustrative): use Promise.race alone and allow the losing operation
to invoke its completion callback after cancellation.

Prefer (adapted excerpt):

~~~typescript
let settled = false;
const finish = (result: "completed" | "aborted") => {
  if (settled) return;
  settled = true;
  cleanup();
  resolve(result);
};
~~~

Reason: the local latch enforces one completion and gives cancellation a
meaningful boundary. Removing the latch to eliminate mutation can introduce
a race. Read the entire function before changing it.

Exception: omit the latch when the native operation guarantees the same
settlement, callback and cleanup contract.

Verify: abort before invocation, abort during refresh, late completion,
rejection and no callback after cancellation.

### E09. Keep resource limits at the actual effect boundary

Source: [reliability-v2-store.ts](../reliability-v2-store.ts),
readBoundedBytes, lines 172–186.

Avoid (illustrative): read an untrusted file into memory in full, then reject
it if it exceeds the limit.

Prefer (adapted excerpt):

~~~typescript
let output = Buffer.allocUnsafe(Math.max(1, Math.min(maxBytes + 1, sizeHint + 1)));
let total = 0;
while (true) {
  if (total > maxBytes) throw new ReliabilityV2StoreError(sizeError, message);
  // Read only available capacity; grow within maxBytes + 1.
}
~~~

Reason: a limit must constrain the resource consumption, not just the
eventual result. Preserve growth, EOF and error handling from the actual
implementation. This excerpt is intentionally incomplete.

Exception: a trusted, already bounded in-memory value may need no additional
read limiter. Do not assume file metadata proves a live read bound.

Verify: exact limit, over-limit, short reads and relevant file safety checks.

### E10. Keep validation proportional to the trust boundary

Source: [reliability-v2-store.ts](../reliability-v2-store.ts),
plainRecord and ownData, lines 120–138.

Avoid (illustrative): cast unknown input to a trusted data structure and
access arbitrary properties during validation.

Prefer (excerpt):

~~~typescript
const descriptor = Object.getOwnPropertyDescriptor(record, key);
return descriptor && "value" in descriptor
  ? descriptor.value
  : undefined;
~~~

Reason: data-descriptor inspection avoids reading accessor values. Preserve
the surrounding exception containment and boundary validation. This does not
make arbitrary proxy objects inert.

Exception: do not repeat the same untrusted-input validation inside an
already validated domain operation unless another trust boundary exists.

Verify: malformed records, accessors, rejected requests and safe containment.

### E11. Understand copying and ownership

Source: [reliability-v2-store.ts](../reliability-v2-store.ts),
immutableStateCopy and its caller, lines 511–521 and 559.

Avoid (illustrative): remove a copy or freeze solely because it is expensive,
without establishing who can retain or mutate the input.

Prefer (existing excerpt):

~~~typescript
return immutableStateCopy(this.loadState(), this.io.readState !== DEFAULT_IO.readState);
~~~

Reason: the current caller distinguishes the default read path from injected
I/O. The helper optionally clones and then freezes the tree. Copying has a
cost; so does aliasing. The audit did not establish that another copy is
redundant or quantify memory costs. Inspect ownership before changing it.

Exception: transfer of an exclusively owned value can eliminate copying if
the boundary proves exclusive ownership and preserves the snapshot contract.

Verify: caller mutation isolation, frozen snapshots, injected I/O behavior;
measure peak heap and latency before claiming a performance improvement.

### E12. Observe effects without granting new authority

Source: [modules/pi/classifier-context.ts](../modules/pi/classifier-context.ts),
invalidate and authority, lines 53–69.

Avoid (illustrative): retain an old witness after a model or session authority
change because a diagnostic record still refers to it.

Prefer (excerpt):

~~~typescript
const witness = witnesses.get(manager);
witnesses.delete(manager);
if (witness) {
  deps.trace(manager, witness.proof.userMessage.deref(), "witness_invalidated", reason);
}
~~~

Reason: revoke the actual witness before reporting the event. The related
authority predicate binds it to session, branch, manual generation, config
generation and enablement. Diagnostics report facts; they do not replace
authority checks. Preserve the existing lifecycle and privacy contracts.

Exception: a bounded, content-free historical diagnostic can outlive authority
if it cannot be used as current admission proof.

Verify: invalidation and rejected stale authority on actual lifecycle events,
including relevant native user journeys. Trace output alone is not proof.

## Audit observations and limits

| Observation | Source | Disposition |
| --- | --- | --- |
| Precise classification outcomes and snapshot-based SDK inputs support local reasoning. | classification-pipeline.ts; router.ts | Retain. |
| Local collection mutation and staged publication preserve explicit ownership. | runtime-allowance-composition.ts | Retain; verify atomic rejection if changed. |
| Current validity is derived instead of stored as another flag. | runtime-dimout-observation.ts | Retain. |
| Native cancellation plus an explicit settlement latch serves distinct contracts. | ui/probe-progress.ts; registry-refresh.ts | Retain; do not mechanically remove state. |
| Conditional array spreads in classifierAttemptLines create small intermediate arrays. A direct local push loop is an alternative, not a demonstrated improvement. | ui/preview-report.ts, lines 260–269 | Optional review candidate only; no performance or defect claim. |
| Snapshot copying and recursive freezing merit ownership and workload analysis before changes. | reliability-v2-store.ts | Measure only if authorized; no refactor implied. |
| Witness invalidation and authority checks are necessary complexity. | modules/pi/classifier-context.ts | Retain; do not weaken safety for brevity. |

The audit is representative, not a whole-codebase review. No independent
review verdict, runtime behavior proof, or benchmark is claimed.

## Review and verification

Use the existing governance process. Crux challenges whether a proposed
mechanism is necessary. The implementation owner chooses and verifies the
simplest sufficient design. Axiom reviews actual code and callers for material
unnecessary complexity and contract violations. Prism retains its existing
user experience responsibility.

A material complexity finding identifies a location, a concrete consequence
and a simpler or safer alternative. Do not reject a change solely for a
preference, line count, a local mutation, a helper or a duplicated expression.

Use existing architecture, AST, duplication, dead-code, complexity, contract,
mutation and profiling tools where applicable. Their existing thresholds and
gates remain authoritative. A passing tool cannot prove ease of reasoning;
a heuristic finding alone cannot prove a defect.

Add examples when an observed engineering problem teaches a distinct lesson.
Keep them concise, source-grounded, explicit about exceptions, and checked
against the current contract. Do not add an example as a pretext for unrelated
production work.
