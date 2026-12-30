# Engineering guidance

Optimize in this order: safety, predictable performance, developer experience.
Prefer obvious code over clever code. Choose the simplest sufficient system,
not the smallest diff. Justify departures from these preferences with actual
constraints. [AGENTS.md](../AGENTS.md) owns what is mandatory in
[Mandatory engineering contracts](../AGENTS.md#mandatory-engineering-contracts);
this guide explains how to meet them.

Execution-Oriented Engineering (EOE v1.3.1) complements these principles:
minimize the work to execute, understand, maintain and extend a program.
Correctness, security and behavioral contracts are hard constraints. Meet
workload and resource budgets; among designs that meet them, prefer the
clearer, more maintainable and extensible design over marginal or uncertain
speed gains. See the optional [pattern catalogue](engineering-patterns.md)
when choosing an implementation technique.

## 1. Local reasoning

- Read the owner, callers and tests before changing a contract.
- Keep decisions and their invariants together. Give values meaningful names
  and explicit units. Declare variables near their first use.
- Make each function understandable from its inputs and local code. Avoid
  hidden dependencies, temporal coupling and distant mutations.
- Prefer a few named steps with visible outcomes and effect boundaries.
  A reviewer should be able to trace decisions and transitions without
  reconstructing a framework.

## 2. Explicit data flow

Pass the facts a function needs, not a service container or unrelated state.
Separate decisions from effects. Make failure outcomes explicit in the type.

~~~typescript
type Selection =
  | { kind: "selected"; id: string }
  | { kind: "unavailable"; reason: "none_eligible" | "all_excluded" };
~~~

Prefer mutually exclusive states to combinations of optional fields and flags.
Validate external values before constructing trusted types. Preserve wire
contracts; do not make external data conform by casting it.
Narrow on the actual semantic outcome. Preserve exposed nested fields,
including absence versus explicit values, ordering and failure reasons.

## 3. Minimal mutable state

Prefer immutable inputs and derived values. Keep necessary mutation local,
intentional and short-lived. Avoid shared mutable state.

~~~typescript
function isCurrent(observedAtMs: number, expiresAtMs: number, nowMs: number): boolean {
  return observedAtMs <= nowMs && nowMs < expiresAtMs;
}
~~~

Use validated timestamps. Do not store a second freshness flag that can become
stale. Keep historical snapshots when the contract needs them. Use
`performance.now()` for in-process durations and deadlines; `Date.now()` for
persisted timestamps.
Retain only the information a downstream decision or observable output needs.
Consolidate state by ownership, not by adding a container around unrelated facts.

## 4. Single source of truth (DRY)

Assign each fact, invariant and policy one authoritative owner. A view reports
the owner's decision; it does not implement the decision again.
Share knowledge, not similar syntax. Prefer small incidental duplication to
coupling independent responsibilities.

## 5. Direct control flow

Prefer linear execution, early returns that reduce nesting, and exhaustive
handling of known states. Prefer iteration to input-driven recursion when it
makes work and bounds clearer. Do not hide effects in callbacks or dispatch
tables merely to remove a conditional.

~~~typescript
function select(candidates: readonly Candidate[]): Selection {
  const match = candidates.find(candidate => candidate.eligible);
  if (match === undefined) {
    return { kind: "unavailable", reason: "none_eligible" };
  }
  return { kind: "selected", id: match.id };
}
~~~

Candidate represents validated data. Use a state machine only for actual
lifecycle states. Extract a function when it names a cohesive decision, not
merely to move complexity elsewhere. A `default:` branch can silently absorb
a new member of a closed union. Where that would be wrong, leave `default:` out
so the new member is reported.

## 6. Justified abstractions (SOLID)

An abstraction must hide a real decision or reduce what callers need to know.
Prefer reuse, removal or no change before adding a mechanism.

- SRP: keep decisions with different reasons to change separate.
- OCP: extend stable contracts for actual variation, not imagined needs.
- LSP: preserve common observable behavior, failures and cancellation.
  Expose genuine capability differences.
- ISP: expose only operations and facts consumers need.
- DIP: keep reusable policy independent of host effects.

Do not add forwarding wrappers, interfaces, classes, generic helpers or
registries without a concrete benefit. Prefer a direct call to a stable
native API. See [module design](module-design-guide.md), which is proposed
guidance, not migration approval.

## 7. Native capabilities first

Use standard language, runtime and host facilities when they satisfy the
contract. Do not recreate their lifecycle, cancellation, retry or error
handling. Check uncertain API behavior against running code; use disposable
prototypes where needed.

Reuse existing deadline and retry owners. Do not introduce a second timeout
or retry layer merely because a caller can. A cancellation signal requests
cancellation; it does not prove the operation stopped.

## 8. Explicit effect authority (design by contract)

See [Mandatory engineering contracts](../AGENTS.md#mandatory-engineering-contracts).
Use types for representable invariants, runtime validation for untrusted input,
and contained assertions for impossible internal states. Tests do not enforce
runtime contracts.

~~~typescript
type Publication =
  | { kind: "published" }
  | { kind: "discarded"; reason: "aborted" | "stale" };

async function computeAndPublish(signal: AbortSignal, generation: number): Promise<Publication> {
  let result: Result;
  try {
    result = await compute(signal);
  } catch (error) {
    if (signal.aborted) return { kind: "discarded", reason: "aborted" };
    throw error;
  }
  if (signal.aborted) return { kind: "discarded", reason: "aborted" };
  if (generation !== currentGeneration()) return { kind: "discarded", reason: "stale" };
  publish(result);
  return { kind: "published" };
}
~~~

This assumes settled computation, a generation covering all revocable
authority, and synchronous publication. Otherwise recheck at the actual
effect boundary. Reject stale and duplicate completion. Preserve ownership
of acquisition, cancellation, settlement and cleanup.

The generation check rejects stale results, not a second attempt within the
same generation; see [refresh.ts](../modules/allowance-acquisition/refresh.ts)
for one-slot-per-provider duplicate handling.

Await or return owned promises. Detached work needs an explicit owner,
failure handling and lifecycle. Prefixing a promise with void does not
contain its rejection. Use `void` only when the callee contains its own
rejection. Never swallow failures just to satisfy a lint rule.

## 9. Bounded resources

See [Mandatory engineering contracts](../AGENTS.md#mandatory-engineering-contracts).
Bound waiting separately from data size. Check bounds before allocation or
mutation. Count existing and concurrent resources, including temporary copies.
A file size check alone does not bound a changing file; a byte limit does not
bound blocking I/O. Use the appropriate native deadline and cancellation
contract.

~~~typescript
function canAppend(used: number, incoming: number, limit: number): boolean {
  return used <= limit && incoming <= limit - used;
}
~~~

Assume all three inputs are validated nonnegative safe integers in the same
unit.

## 10. Defensive programming at the right boundary

See [Mandatory engineering contracts](../AGENTS.md#mandatory-engineering-contracts).
Validate again at an independent trust boundary or when authority can change.
Use narrow trusted types within the owner. Do not duplicate checks without a
distinct failure mode. Do not hide defects with invented defaults or broad
catches. Return a result for expected failures; throw for defects; contain
throws at the host hook boundary.

For persisted state, reuse the existing atomic-write and lock code
([storage.ts](../storage.ts), [reliability-v2-store.ts](../reliability-v2-store.ts),
[reconciliation-store.ts](../reconciliation-store.ts)). An atomic rename is
not compare-and-swap. Reject an unknown schema or state version at the owning
boundary instead of guessing its meaning.

When compiler or lint rejects code, fix the contract rather than the symptom:

| Finding | Required decision |
| --- | --- |
| Unchecked index | Iterate over values when possible; otherwise prove presence or handle absence. |
| Optional value | Distinguish omission, undefined, zero, false and empty values. |
| Unsafe type | Validate unknown data and narrow it; do not assert a convenient type. |
| Boolean conversion | Remove redundant conversion; retain intentional truthiness semantics. |
| Unowned promise | Await, return or explicitly transfer ownership. |

~~~typescript
// Avoid: const item = items[index]!;
const item = items[index];
if (item === undefined) return unavailable();
~~~

Use the actual rejection contract; do not invent unavailable() just to clear
a diagnostic. For a guaranteed internal index, establish that invariant
without an unchecked assertion.

~~~typescript
// Avoid: const patch = timeoutMs ? { timeoutMs } : {};
const patch = timeoutMs === undefined ? {} : { timeoutMs };
~~~

This applies where zero is valid and omission represents absence. Preserve
explicit undefined if the contract distinguishes it.

~~~typescript
// For a value already typed boolean:
return enabled; // not Boolean(enabled)
~~~

Do not remove a conversion that intentionally turns a non-boolean value
into a boolean result. Preserve observable behavior during remediation.
Do not widen APIs, fabricate defaults, add suppressions or weaken tests,
discovery or gates to make checks pass. Follow [developer tooling](dev-tooling.md).

## 11. Understand execution cost

Estimate worst-case work, allocation, copies, retention and I/O at expected
frequency and concurrency. Consider failure amplification. Avoid repeated
scans, repeated allocation and unnecessary work on hot paths. Measure
material performance claims before optimizing.

~~~typescript
// Avoid: copies the array on every step
candidates.reduce<string[]>((acc, c) => (c.eligible ? [...acc, c.id] : acc), []);
// Also fine
candidates.filter((c) => c.eligible).map((c) => c.id);

const ids: string[] = [];
for (const candidate of candidates) {
  if (candidate.eligible) ids.push(candidate.id);
}
~~~

A private accumulator avoids copying a growing array on each iteration.
The input must be bounded. Do not mutate caller-owned values or remove
copies required for isolation. Prefer suitable data structures over clever
micro-optimizations. Eliminate unused work only when skipping it preserves
observable evaluation, failures and effects. Prefer an algorithmic improvement
or a small independent simplification over a wholesale style rewrite. Keep
measured hot paths direct and allocation-conscious.

## 12. Observable behavior and evidence

- Expose decisions, rejection reasons and relevant transitions. Diagnostics
  report facts, not policy. Exclude sensitive content.
- Explain non-obvious intent, invariants and trade-offs. Put the explanation
  of why a critical transition preserves the invariant in a comment at the
  transition. Preserve public contract JSDoc. Remove stale comments,
  commented-out code and narration.
- See [Mandatory engineering contracts](../AGENTS.md#mandatory-engineering-contracts)
  and [Contract-oriented test design](testing-coverage.md#contract-oriented-test-design).
  Separate forbidden outcomes from progress under stated assumptions. Trace
  missing, stale, early, late and duplicate feedback across owners. Use
  [bounded models](../tests/reliability-v2-state-machine.test.ts) only when
  event order obscures a real risk.

Models, helper tests, passing suite totals and static checks do not replace
required real-boundary evidence. Follow [testing coverage](testing-coverage.md).

## Bifrost application

- Separate reusable routing policy from Pi effects. Preserve the authoritative
  resolver (`resolveConfiguredTier` in [routing.ts](../routing.ts)), the
  resolve-only SDK, explicit model/tier boundaries and host ownership of
  dispatch, credentials, persistence and settlement. Preserve product and
  accepted ADR contracts ([ADR status](adr-status.md)).
- When changing a large existing function, put new decisions in a separate
  function or module that takes explicit inputs. Do not add closure state to
  `bifrostExtension`. Do not refactor unrelated code.
- Validate provider judgments, configuration and persisted state. Distinguish
  observations from authoritative policy and current eligibility.
- Use native lifecycle and cancellation. Never assume timeout means settlement,
  replay unsafe work or invent another retry owner.
- `package.json` exports `./*`, so changing a root module's exports can break
  consumers. Follow adopted formatting and quality rules. These examples do
  not authorize unrelated migrations.
