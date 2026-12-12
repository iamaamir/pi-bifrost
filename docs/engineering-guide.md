# Engineering guidance

**Audience:** Developers, implementation agents and reviewers.

[AGENTS.md](../AGENTS.md) defines the rules. This guide explains their application.
Bifrost combines Carmack-inspired local reasoning with
[TigerStyle](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/TIGER_STYLE.md):
safety, predictable performance, then developer experience.

Apply the rules to new or materially affected behavior, including tests and CI.
Do not rewrite unrelated code. Accepted ADRs, ownership, the
[coverage contract](testing-coverage.md), [developer tooling](dev-tooling.md)
and [agent governance](agent-governance.md) remain authoritative. Resolve
conflicts with the owner. This guide adds no gate or feature.

## TypeScript adaptation

| Topic | Application |
| --- | --- |
| Control and types | Use precise states and exhaustive handling. Input-driven recursion needs a proven work/depth bound. |
| Assertions | Validate at trust boundaries; check producer and consumer at independent trust or persistence boundaries. No assertion quota or gratuitous host termination. |
| Resources | A finite collection is not necessarily bounded enough. Long-lived listeners need lifecycle and cleanup. Bound retention and transient allocation. |
| Numbers | State units and ranges. Use bigint only for a real domain need; preserve serialization and API contracts. |
| Async | Returning, awaiting or tracking a promise can transfer ownership. Discarding it does not. A timeout or rejection handler does not prove settlement. |
| Performance | Estimate workload, frequency, CPU, memory, disk/network cost and failure amplification. Measure material changes. Avoid speculative batching or background infrastructure. |
| Style | Do not import Zig naming, static allocation or arbitrary quotas. Follow adopted deterministic formatting and complexity rules. |

## Decision procedure

1. Identify requirement, owner, callers, invariants and observable effects.
2. Compare no change, removal, native mechanisms and new code.
3. Choose the simplest sufficient solution. Justify added state, copies or indirection.
4. Check applicable mandatory contracts in AGENTS.md.
5. Verify the affected boundary. Reuse existing evidence and fault controls.

For critical algorithms, explain why transitions preserve invariants and
terminate. For lifecycles, state forbidden outcomes, progress assumptions,
error ownership and relevant event orders. For modules, name the decision
hidden from callers; compare change propagation and shared observable contracts.
See the proposed [module design guide](module-design-guide.md). For cross-owner
effects, trace authorization and missing, stale, early, late or duplicate feedback.
Use a bounded model or event table only to resolve material uncertainty.
Name evidence that could disprove the claim.

## Enforcement and evidence

| Contract | Mechanism | Evidence |
| --- | --- | --- |
| States and ranges | Types, runtime validation | Typecheck, valid/invalid boundaries |
| Authority | Admission, settlement, revocation | Real host/SDK tests, rejected effects |
| Bounds | Caps, termination, cleanup | Limit and limit-plus-one, timeout, late completion |
| Architecture | Module contracts and architecture checks | check:arch, integration/package tests |
| Structure | AST and lint rules | check:ast, lint, rule self-tests |
| Complexity | Complexity, duplication and dead-code checks | Existing budgets and source inspection |
| Failure and invariants | Error/result contracts | Fault controls, native journeys |
| Cost | Bounded mechanisms | bench, profile:cpu, profile:heap or relevant measurements |
| Local reasoning | Implementation review, Axiom | Concrete consequences and simpler alternatives |

Checks detect only encoded rules; check:contracts checks specific host
environment-variable usage. Tool settings and migration belong in the tooling
guide and ADRs. Do not claim proposed rules are active.
[Scheduled mutation measurement](mutation-testing.md) is not a release gate;
required focused faults follow the coverage contract.

In existing task or PR evidence, record each affected critical invariant,
owner, enforcement location, bound or failure behavior, and discriminating
test. Where no numerical limit applies, explain progress or ownership.
No separate registry, modeling gate or per-helper checklist.

## Source audit and examples

Baseline: [730ec47961d0effa8a6a211fc43d8326e39512fd](https://github.com/iamaamir/pi-bifrost/tree/730ec47961d0effa8a6a211fc43d8326e39512fd).
Initial audit: representative functions in nine production files. Examples
are illustrative or adapted excerpts, not drop-in replacements. Preserve
surrounding contracts. No defects, runtime results, benchmarks or exhaustive
coverage are established by inspection.

### E01. Represent distinct outcomes with precise types

Source: [classification-pipeline.ts](../classification-pipeline.ts),
ClassificationResult, lines 69–72.

Represent distinct outcomes with a discriminated union, not unrelated optional fields.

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

**Preserve:** Keep real metadata and readonly fields. Validate optional wire fields at ingress.

**Verify:** Each outcome, including absence of a tier.

### E02. Make dependencies and authority explicit

Source: [router.ts](../router.ts), createRouterWithRuleCompiler, lines 684–698.

Capture snapshots and options explicitly, not hidden host state in reusable policy.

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

**Preserve:** Host adapters may read owned state. Avoid speculative ports.

**Verify:** SDK boundary, package and host integration.

### E03. Derive facts at the read boundary

Source: [runtime-dimout-observation.ts](../runtime-dimout-observation.ts),
reportObservation, lines 82–91.

Derive freshness from evidence and time, not another synchronized flag.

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

**Preserve:** Preserve historical snapshots where required. Escape IDs at presentation.

**Verify:** Exact deadline, missing evidence, early time and output escaping.

### E04. Local mutation can be simpler than persistent copying

Source: [runtime-allowance-composition.ts](../runtime-allowance-composition.ts),
extendRuntimeSources, lines 15–23.

Use a private working collection instead of copying it on each addition.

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

**Preserve:** Keep evolving eligibility/ID checks, unchanged identity and freezing. Do not mutate caller state.

**Verify:** Eligibility, unique IDs, unchanged identity and input isolation.

### E05. Make complete outcomes apparent

Source: [ui/preview-report.ts](../ui/preview-report.ts), dimoutTraceLine,
lines 271–278.

Return complete outcomes instead of assembling fragments across branches.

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

**Preserve:** A local list suits variable-length reports. Keep observe distinct from active selection.

**Verify:** Exact neutral, observe and active output, including counts.

### E06. Keep meaningful ownership abstractions

Source: [runtime-allowance-composition.ts](../runtime-allowance-composition.ts),
publishDimoutRuntimeEvidence, lines 26–40.

Use the Economics publication owner, not duplicated allowance policy.

Prefer (adapted):

~~~typescript
let next = snapshot;
for (const source of sources) {
  const result = publishReportedAllowance(next, policy, source, windows, observedAt);
  if (!result.accepted) return { ...result, snapshot };
  next = result.snapshot;
}
~~~

**Preserve:** Stage updates privately; return the original snapshot on rejection. Formatting duplication can be acceptable.

**Verify:** Later rejection leaves no partial publication; successful continuity.

### E07. Use native cancellation and keep cleanup adjacent

Source: [ui/probe-progress.ts](../ui/probe-progress.ts),
withProgressCancellation, lines 112–130.

Combine native abort signals and keep listener cleanup with its owner.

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

**Preserve:** Cancellation does not guarantee settlement. Preserve non-TUI behavior; bound uncooperative dependencies where necessary.

**Verify:** Completion, Escape, host abort, rejection and listener cleanup.

### E08. Preserve necessary lifecycle state

Source: [registry-refresh.ts](../registry-refresh.ts),
waitForRegistryRefresh, lines 40–74.

Use a settlement latch for late callbacks; Promise.race alone is insufficient.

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

**Preserve:** Remove it only with equivalent native settlement and cleanup guarantees.

**Verify:** Abort before/during refresh, rejection, late callback and one completion.

### E09. Keep resource limits at the actual effect boundary

Source: [reliability-v2-store.ts](../reliability-v2-store.ts),
readBoundedBytes, lines 172–192.

Enforce a file size limit while reading, not after full allocation.

Prefer (adapted excerpt):

~~~typescript
let output = Buffer.allocUnsafe(Math.max(1, Math.min(maxBytes + 1, sizeHint + 1)));
let total = 0;
while (true) {
  if (total > maxBytes) throw new ReliabilityV2StoreError(sizeError, message);
  if (total < output.length) {
    const count = fs.readSync(fd, output, total, output.length - total, null);
    if (count === 0) break;
    total += count;
  } else if (output.length === maxBytes + 1) {
    throw new ReliabilityV2StoreError(sizeError, message);
  } else {
    const expanded = Buffer.allocUnsafe(Math.min(maxBytes + 1, output.length * 2));
    output.copy(expanded, 0, 0, total);
    output = expanded;
  }
}
return output.subarray(0, total);
~~~

**Preserve:** Validate size bounds at the owner. File metadata alone does not bound a live read.

**Verify:** Exact limit, over-limit, short reads and file safety.

### E10. Keep validation proportional to the trust boundary

Source: [reliability-v2-store.ts](../reliability-v2-store.ts),
plainRecord and ownData, lines 120–138.

Inspect own data descriptors instead of casting unknown records or reading accessors.

Prefer (excerpt):

~~~typescript
try {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
} catch {
  return undefined;
}
~~~

**Preserve:** Keep exception containment; proxies are not inert. Avoid repeated validation inside trusted domains.

**Verify:** Malformed records, accessors, rejection and containment.

### E11. Understand copying and ownership

Source: [reliability-v2-store.ts](../reliability-v2-store.ts),
immutableStateCopy and its caller, lines 511–521 and 559.

Establish ownership before removing copies or freezing.

Prefer (existing excerpt):

~~~typescript
return immutableStateCopy(this.loadState(), this.io.readState !== DEFAULT_IO.readState);
~~~

**Preserve:** Default and injected I/O differ. Exclusive transfer may eliminate copying if isolation remains.

**Verify:** Caller mutation, frozen snapshots, injected I/O; measure peak heap/latency.

### E12. Observe effects without granting new authority

Source: [modules/pi/classifier-context.ts](../modules/pi/classifier-context.ts),
invalidate and authority, lines 53–69.

Revoke the witness before reporting invalidation; diagnostics report facts, not authority.

Prefer (excerpt):

~~~typescript
const witness = witnesses.get(manager);
witnesses.delete(manager);
if (witness) {
  deps.trace(manager, witness.proof.userMessage.deref(), "witness_invalidated", reason);
}
~~~

**Preserve:** Preserve identity/generation and privacy. Historical diagnostics cannot authorize effects.

**Verify:** Native invalidation, stale rejection and eligibility.

### E13. Reject unsafe numeric values at the boundary

Source: [reliability-v2-store.ts](../reliability-v2-store.ts), timestamp,
lines 155–157; [router.ts](../router.ts), checkSnapshot, lines 621–625.

Check numeric type, finiteness, units and range. Reject unsafe integers.

Avoid (illustrative):

~~~typescript
const timestampMs = Number(raw);
if (timestampMs < 0) return undefined;
~~~

Prefer (existing reliability-store predicate):

~~~typescript
return typeof value === "number"
  && Number.isSafeInteger(value)
  && value >= 0
  && value <= MAX_TIMESTAMP;
~~~

**Preserve:** Ratios may be fractional. Validate derived arithmetic too.

**Verify:** Zero, maximum, over-limit, negative, fractional, non-finite, unsafe and wrong-type inputs.

### E14. Bound waiting and reject late results

Source: [router.ts](../router.ts), createClassifier, lines 567–619.

Bound waiting and reject cancelled or invalid judgments after suspension.

Avoid (illustrative):

~~~typescript
const judgment = await port.classify(request, signal);
return judgment;
~~~

Prefer (excerpt):

~~~typescript
const judgment = await Promise.race([response, timedOut, cancelled]);
if (callerSignal?.aborted || controller.signal.aborted
    || !isValidJudgment(judgment, tiers)) return undefined;
~~~

**Preserve:** Preserve timer/listener cleanup and cancellation. Timeout does not stop every provider or grant SDK dispatch/retry authority.

**Verify:** Timeout, abort, late response, invalid judgment and cleanup; prove settlement before reuse of effectful work.

### E15. Revalidate authority at a lifecycle transition

Source: [modules/pi/classifier-context.ts](../modules/pi/classifier-context.ts),
settle and eligibleWitness, lines 84–98.

Recheck authority at settlement; creation-time checks are not permanent.

Prefer (excerpt):

~~~typescript
if (aborted || ctx.sessionManager.getLeafId() !== witness.leaf
    || !authority(ctx, witness.proof)) {
  invalidate(ctx.sessionManager, aborted ? "settlement_aborted" : "settlement_changed");
  return;
}
witness.settled = true;
~~~

**Preserve:** Eligibility also requires current generation and settlement. Immutable synchronous inputs need no repeat check.

**Verify:** Branch change, abort, generation mismatch, valid settlement and stale rejection.

### E16. Separate safety from conditional progress

Source: [classifier-context.ts](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/modules/pi/classifier-context.ts); see E12 and E15.

An unsettled or revoked witness cannot authorize context. A fresh witness
can become eligible after valid settlement if host events, lineage, generation,
enablement and recipient policy permit it. Recording a witness does not guarantee progress.

**Verify:** relevant orders of settlement, cancellation, replacement and generation changes.
[R02](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7634945595):
1,520 abstract states through depth seven, zero safety violations; three faulty
models produced counterexamples. No host equivalence or liveness proof.

### E17. Compare observable contracts, not signatures

Source: [TypeSafe decoder](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/typesafe-classifier.ts#L71-L119)
and [Pi-native decoder](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/classifier-pi-native.ts#L133-L160).

A common return type does not establish compatibility. With the same explicit
threshold and tiers, both decoders must reject invalid choices and probabilities,
and preserve provenance. Keep wire checks, host stop reason, credentials,
defaults and context capabilities distinct.

**Verify:** common positive and negative cases at both actual boundaries;
backend-specific error, cancellation, retry and disclosure cases.
[R03](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7635028989):
21,600 paired extracted-decoder cases, zero oracle mismatches; removing the
native sum check caused 624 mismatches. No full transport equivalence proof.

### E18. Preserve safe interactions across owners

Source: [ADR 0030](adr/0030-native-auto-failover.md),
[ADR 0023](adr/0023-bounded-allowance-recovery.md) and
[retry selection](https://github.com/iamaamir/pi-bifrost/blob/730ec47961d0effa8a6a211fc43d8326e39512fd/index.ts#L3545-L3580).

Pi owns native retry opportunities. Selection alone cannot authorize dispatch.
Prove original lineage, fresh settlement, current authority and eligibility at
admission and dispatch. Missing feedback grants no authority. Do not stack
terminal allowance recovery after native substitution.

**Verify:** stale/duplicate settlement, revoked authority and rejected admission
through the real path.
[R04](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7635053044):
264 abstract states through depth nine, zero unsafe transitions; six faulty
variants produced unsafe transitions. No actual persistence, lease lifecycle,
multiple retries or host execution in the model.

## Audit observations and limits

Retain precise outcomes, explicit snapshots, derived validity, staged publication,
native cancellation, bounded reads and witness authority. Conditional report
arrays and snapshot copy costs are review candidates only; no defect or
performance regression demonstrated.

[R01](https://github.com/iamaamir/pi-bifrost/issues/560#issuecomment-7634899135)
compares Dijkstra, Hoare, Parnas, Ousterhout, Lamport, Liskov/Wing, Leveson,
Feynman and Nygard with existing Bifrost contracts. R02–R04 are prior research
results, not rerun here. These experiments do not establish formal verification,
native behavior or exhaustive literature coverage.

## Review and verification

Follow [agent governance](agent-governance.md). Crux challenges premises.
Axiom enforces engineering quality; Prism enforces product/UX quality.
Material findings need a concrete consequence and a safer or simpler alternative.
Separate proof gaps from demonstrated defects. Size, local mutation, helpers,
syntax and duplication alone are not defects.

Add concise examples only when they teach a distinct lesson. State the source,
counterexample, preservation constraints and verification.
