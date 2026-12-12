# Engineering guidance

**Audience:** Developers, implementation agents and reviewers.

Write code that makes correctness apparent. Optimize for the lifetime cost of
understanding, verifying, debugging and changing the system.

This guide explains the engineering principles in [AGENTS.md](../AGENTS.md).
Bifrost adopts an explicit TypeScript adaptation of
[TigerStyle](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/TIGER_STYLE.md),
combined with John Carmack-inspired local reasoning. Safety takes precedence,
then predictable performance, then developer experience. Simplicity supports
all three. This is Bifrost's contract, not a claim of literal compliance with
TigerBeetle's Zig-specific rules.

Accepted ADRs, product boundaries, module ownership, the
[coverage contract](testing-coverage.md), [developer tooling](dev-tooling.md)
and [agent governance](agent-governance.md) retain their authority. This guide
adds no approval gate, tool, threshold, migration authority or product feature.

## Adoption and authority

The mandatory engineering contracts in AGENTS.md apply to new or materially
affected behavior, including tests, tooling and CI where relevant. Apply them
to the affected boundary, not every unrelated legacy function. A material
violation is a finding under the existing governance rules. Do not downgrade
an existing safety requirement, broaden effect authority, or waive required
evidence to satisfy this guide.

An engineering preference may yield to a concrete requirement or measured
trade-off. A mandatory safety contract may not be waived by the implementation
agent. If a contract conflicts with an accepted ADR or host capability, stop
the affected work and resolve it through the existing owner decision process.

### TigerStyle adaptation

| Principle | Bifrost rule | Adaptation |
| --- | --- | --- |
| Safety and direct control | Make valid states and effect authority explicit; prefer simple branches and bounded iteration. | Use discriminated unions and exhaustive handling where appropriate. No blanket ban on recursion: require a proven depth/work bound for input-driven recursion. |
| Limits | Bound input, queues, retries, concurrency, waits, cache retention and resource growth at the owning boundary. | A finite collection is sufficient only if its size or cost is bounded for the contract. Long-lived host listeners require lifecycle and cleanup, not arbitrary iteration limits. |
| Assertions | Enforce meaningful preconditions, transitions and postconditions. Check both accepted and rejected states. Use producer/consumer checks when data crosses an independent trust or persistence boundary. | No assertion-density quota. Prefer types, validation or explicit rejection where appropriate. Internal invariant failures must prevent unsafe effects without gratuitously terminating the host. |
| Error handling | Separate expected operational failure from internal contract failure; preserve useful context and safe settlement. | Use the established result or error contract. Do not turn every error into a crash, success, or silent retry. |
| Memory | Establish maximum retained data and bounded transient allocation; avoid unnecessary copies. | Node uses managed, dynamic memory. Do not require static allocation or invent an allocator layer. Measure heap/latency for material changes. |
| Numeric safety | State units and allowed ranges. Validate finite values, safe integers where integral, and arithmetic results that can escape bounds. | JavaScript numbers are not fixed-width integer types. Use bigint only when the actual domain requires it; preserve serialization and API compatibility. |
| Async authority | Keep effect authority and cleanup explicit. Recheck revocable facts after suspension at the affected commit or dispatch boundary. | Promise.race bounds waiting, not the losing operation. Native Pi owns its lifecycle and retries. |
| Performance | Estimate input size, operation frequency, network/disk/heap/CPU cost and worst-case amplification before design. Measure material performance claims. | Prefer suitable data structures and bounded batching only when the workload warrants it; do not add background infrastructure speculatively. |
| Developer experience | Minimize scope, hidden state, indirection and unnecessary dependencies. Name units and important domain distinctions. | Preserve TypeScript conventions and existing contracts. No arbitrary function-length, line-width or helper-count quota. |
| Technical debt | Resolve material defects and proof gaps in the authorized change before acceptance. | Do not rewrite unrelated legacy code. Record unrelated findings through existing governance when authorized. |

These adaptations are deliberate. In particular, do not import TigerBeetle's
static-allocation requirement, assertion-count target, Zig naming conventions,
or fixed function-length limit as Bifrost rules.

### Enforcement and evidence

| Contract | Primary enforcement | Supporting evidence |
| --- | --- | --- |
| Valid states and numeric ranges | TypeScript and owning runtime validation | Typecheck; valid, boundary and invalid cases; targeted fault control when applicable |
| Safety and effect authority | Runtime preconditions, admission and settlement contracts | Affected host/SDK boundary tests, cancellation and rejected-effect cases |
| Work and resource bounds | Runtime caps, progress/termination conditions and owned cleanup | Limit and limit-plus-one cases, timeout/late completion, resource measurements where material |
| Dependency direction and ownership | Existing architecture rules and module contracts | check:arch and relevant integration/package checks |
| Structural rules | Existing AST and lint rules | check:ast, lint and their existing self-tests |
| Complexity and dead code | Existing complexity, duplication and dead-code checks | Existing budgets; inspect actual data flow and callers |
| Failure handling and invariants | Runtime error/result contracts | Deterministic fault cases, applicable mutation controls, native journeys |
| Execution cost | Design cost estimate and bounded mechanisms | bench, profile:cpu, profile:heap or equivalent relevant existing evidence |
| Local reasoning and abstraction | Implementation self-review and independent Axiom | Concrete source-level consequences, not subjective style scores |

The tools detect only their encoded rules. For example, check:contracts checks
specific host environment-variable usage, not every business invariant.
[Scheduled mutation measurement](mutation-testing.md) is not a release gate;
required focused fault controls remain governed by the coverage contract.
Tool-specific configuration, scope and migration belong to the developer
tooling guide and accepted ADRs, updated with verified implementation.
Do not describe a proposed rule as active enforcement. Existing CI qualification
and revision-bound evidence remain unchanged.

For an affected critical boundary, use the existing task or PR evidence to
identify the invariant, its owner, the enforcement location, the applicable
bound or failure behavior, and the test that can distinguish a violation.
Do not create a parallel registry, a checklist for every helper, or another
mandatory command. Where a limit is not numerical, state the progress or
ownership argument and how the affected behavior is verified.

## Decision procedure

1. Identify the actual requirement, responsible owner, callers, invariants and
   observable behavior.
2. Compare no change, removal, existing or native mechanisms, and new code.
3. Choose the simplest sufficient solution. Keep effects and data flow explicit.
4. Justify material additional state, indirection, copying or abstractions.
5. Check the applicable mandatory engineering contracts: bounds, numeric ranges,
   authority after suspension, failure containment and cleanup.
6. Verify the affected behavior and contracts using the existing coverage rules.

Prefer cohesive code over fragmented code, not inlining at all costs. Prefer
explicit data flow over shared mutable state, not immutability at all costs.
Never remove validation or lifecycle checks merely to shorten code.

## Reason about critical contracts

Use the following techniques when the affected behavior warrants them. Record
the result in existing delivery evidence; do not create a separate review or
modeling gate.

- For critical algorithms, name the precondition, invariant, postcondition
  and failure effect. Explain why each transition preserves the invariant,
  including boundary cases and termination. Tests challenge the argument;
  test counts alone cannot establish it.
- For asynchronous lifecycles, separate safety (what must never occur) from
  conditional progress (what must occur if the stated assumptions hold).
  Consider relevant event orders, cancellation, stale feedback and duplicate
  or late completion. State which owner observes errors and settlement.
  Returning, awaiting or tracking a promise can transfer ownership; discarding
  it does not. A timeout or a rejection handler alone does not prove cleanup.
- For module design, name the decision that the interface hides and compare
  which callers change if that decision changes. Prefer a contract that
  reduces knowledge at the caller, not a wrapper that merely moves code.
  See the proposed [module design guide](module-design-guide.md).
- For genuinely interchangeable implementations, define the common
  consumer-visible contract and separate backend-specific capabilities.
  Compare each implementation against the common contract, not merely
  against each other. Preserve error, cancellation and effect authority.
- For critical interactions across owners, trace each control action, its
  authorization, the feedback that permits it and the effect of missing,
  stale, early, late or duplicate feedback. Keep a small event table or
  bounded model only if it clarifies a material uncertainty. Check potential
  failure amplification and recovery costs before adding retries or queues.

Keep reasoning and verification proportional to the risk. An abstract model
can expose counterexamples, but does not prove equivalence to production code.
Prefer existing tests and fault controls. Name the evidence that would
disprove the claim, and disclose assumptions and cases not exercised.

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

### E13. Reject unsafe numeric values at the boundary

Source: [reliability-v2-store.ts](../reliability-v2-store.ts), timestamp,
lines 155–157; [router.ts](../router.ts), checkSnapshot, lines 621–625.

Avoid (illustrative):

~~~typescript
const timestampMs = Number(raw);
if (timestampMs < 0) return undefined;
~~~

This accepts coercions and does not reject NaN or unsafe integral values.

Prefer (existing reliability-store predicate):

~~~typescript
return typeof value === "number"
  && Number.isSafeInteger(value)
  && value >= 0
  && value <= MAX_TIMESTAMP;
~~~

Reason: validate representation and domain bounds before values influence
expiry, admission or persistence. Include units in new names where useful.
A valid input does not prove that subsequent arithmetic is safe.

Exception: ratios may require finite fractional numbers. Do not impose an
integer constraint on a fractional domain or use bigint without a real need.

Verify: zero, exact maximum, maximum plus one, negative, fractional,
non-finite, unsafe integer and wrong-type values; verify derived arithmetic
where relevant.

### E14. Bound waiting and reject late results

Source: [router.ts](../router.ts), createClassifier, lines 567–619.

Avoid (illustrative):

~~~typescript
const judgment = await port.classify(request, signal);
return judgment;
~~~

If the caller can cancel or the dependency can stall, this alone provides no
independent wait bound or post-await admission check.

Prefer (excerpt):

~~~typescript
const judgment = await Promise.race([response, timedOut, cancelled]);
if (callerSignal?.aborted || controller.signal.aborted
    || !isValidJudgment(judgment, tiers)) return undefined;
~~~

Reason: the existing classifier races completion against timeout and cancel,
checks the result and clears the timer/listener in finally. The timeout also
signals cancellation. This bounds the caller's wait; it does not prove the
provider has stopped or that every dependency settles. The resolve-only SDK
must not acquire dispatch or retry authority.

Exception: do not add a second timeout or cancellation owner when an existing
native contract already provides the required bound and settlement guarantees.

Verify: timeout, caller abort, late response, invalid judgment, cleanup and
no unauthorized downstream effect. For operations with side effects, also
prove settlement or reject reuse until the owning contract permits it.

### E15. Revalidate authority at a lifecycle transition

Source: [modules/pi/classifier-context.ts](../modules/pi/classifier-context.ts),
settle and eligibleWitness, lines 84–98.

Avoid (illustrative): treat the witness's creation-time authority check as
valid forever, then mark it settled even after a branch or model change.

Prefer (excerpt):

~~~typescript
if (aborted || ctx.sessionManager.getLeafId() !== witness.leaf
    || !authority(ctx, witness.proof)) {
  invalidate(ctx.sessionManager, aborted ? "settlement_aborted" : "settlement_changed");
  return;
}
witness.settled = true;
~~~

Reason: the lifecycle transition checks live authority again; eligibility
later requires settlement, authority and the current classifier generation.
A previous successful check is not a permanent authorization. The existing
witness owner, not diagnostics, decides eligibility.

Exception: immutable inputs within a synchronous pure computation need no
repeated authority check. Do not duplicate live authority policy in consumers.

Verify: changed branch, aborted settlement, generation mismatch, valid
settlement and rejection of stale evidence through the actual host boundary.

### E16. Separate safety from conditional progress

Source: [classifier-context.ts at the research baseline](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/modules/pi/classifier-context.ts);
see also E12 and E15.

Avoid (illustrative): assume a witness will eventually become valid merely
because it was recorded. That does not establish host event delivery.

Prefer: an unsettled or revoked witness cannot authorize context. A fresh
witness can become eligible after valid settlement if the host delivers the
required events and lineage, generation, enablement and recipient policy
still permit it. Keep the real eligibility guards. Separate a bounded wait
from a guarantee of completion.

Verify: valid settlement, cancellation, replacement and generation changes
in relevant orders. The [R02 experiment](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7634945595)
explored 1,520 abstract states to depth seven with no safety violations;
three deliberately faulty models admitted counterexamples. This is bounded
model evidence, not a proof of the actual host lifecycle or eventual progress.

### E17. Compare observable contracts, not signatures

Source: [TypeSafe decoder at the research baseline](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/typesafe-classifier.ts#L71-L119)
and [Pi-native decoder](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/classifier-pi-native.ts#L133-L160).

Avoid (illustrative): assume two classifiers are interchangeable because
both return a classification judgment.

Prefer: under the same explicit threshold and configured tiers, each
decoder must reject invalid choices, non-finite values and invalid
probabilities, and preserve provenance. Do not erase differences in wire
validation, host stop reason, credentials, defaults or context capability.

Verify: shared positive and negative judgment cases against both actual
boundaries, plus backend-specific behavior. The [R03 experiment](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7635028989)
compared extracted decoder bodies over 21,600 paired cases with no oracle
mismatch. Removing the native sum check from an extracted body caused 624
mismatches. It did not exercise complete transports or establish cancellation,
error, retry or disclosure equivalence.

### E18. Preserve safe interactions across owners

Source: [ADR 0030](adr/0030-native-auto-failover.md) and
[ADR 0023](adr/0023-bounded-allowance-recovery.md);
[retry selection at the research baseline](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/index.ts#L3545-L3580).

Avoid (illustrative): treat successful alternate selection as authorization
to dispatch even if the original attempt has not settled or the user has
changed authority.

Prefer: Pi owns the native retry opportunity; Bifrost must prove the
original lineage, settlement, current authority and eligibility at the
existing admission and dispatch boundaries. Missing feedback cannot grant
authority. Do not stack terminal allowance recovery after native substitution.
These are existing constraints, not a new retry policy.

Verify: stale or duplicate settlement, revoked authority and rejected
admission through the real affected path. The [R04 experiment](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7635053044)
explored 264 abstract states to depth nine with no unsafe transitions;
six intentionally faulty model variants produced unsafe transitions.
The model omits actual persistence, lease lifecycle, multiple retries and
host execution. It is not native verification or a defect report.

### Research provenance and limits

[R01](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7634899135)
compared correctness, information hiding, behavioral substitution, lifecycle
reasoning, system interaction safety and evidence discipline with existing
Bifrost contracts. R02–R04 tested bounded or extracted abstractions of
selected source at the same baseline as the initial audit. The experiments
were reported on #560; they were not rerun for this guide. The recommendations
are adapted to existing ownership and verification, not claims of complete
formal verification or full literature coverage. No new tool, runtime
contract, review stage or approval is implied.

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
| Persisted timestamps and SDK clocks have explicit integer ranges; the SDK classifier bounds waiting and rejects cancelled results. | reliability-v2-store.ts; router.ts | Retain; do not infer global numeric or settlement coverage. |

The audit is representative, not a whole-codebase review. No independent
review verdict, runtime behavior proof, or benchmark is claimed.

## Review and verification

Use the existing governance process. Crux challenges whether a proposed
mechanism is necessary. The implementation owner chooses and verifies the
simplest sufficient design. Axiom reviews actual code and callers for material
unnecessary complexity and contract violations. Prism retains its existing
user experience responsibility.

At the existing review boundary, assess applicable mandatory contracts and
identify missing proof separately from demonstrated defects. A material
complexity finding identifies a location, a concrete consequence and a simpler
or safer alternative. Do not reject a change solely for a
preference, line count, a local mutation, a helper or a duplicated expression.

Use existing architecture, AST, duplication, dead-code, complexity, contract,
mutation and profiling tools where applicable. Their existing thresholds and
gates remain authoritative. A passing tool cannot prove ease of reasoning;
a heuristic finding alone cannot prove a defect.

Add examples when an observed engineering problem teaches a distinct lesson.
Keep them concise, source-grounded, explicit about exceptions, and checked
against the current contract. Do not add an example as a pretext for unrelated
production work.
