# Engineering guidance

Optimize for correctness and the cost of understanding, changing and running code.
Prefer the simplest sufficient system, not the smallest diff.
[AGENTS.md](../AGENTS.md) defines mandatory engineering contracts.

## Design

| Principle | Apply it when |
| --- | --- |
| Single responsibility (SRP) | Separate decisions that change for different reasons. Keep a policy and its invariants with one owner. |
| Open/closed (OCP) | Extend a stable contract when real variation exists; do not build extension points for hypothetical needs. |
| Substitution (LSP) | Implementations must preserve common observable guarantees, including failures and cancellation. Expose real capability differences. |
| Interface segregation (ISP) | Consumers depend only on the operations and facts they need. |
| Dependency inversion (DIP) | Reusable policy depends on explicit inputs or narrow contracts, not host effects. Do not wrap stable native APIs without benefit. |
| DRY | Keep one authoritative representation of each fact and policy. Duplicate incidental code rather than couple independent decisions. |
| Design by contract (DbC) | Define valid inputs, invariants, results and failure effects. Enforce them at the owning boundary. Tests challenge the contract; they do not enforce it at runtime. |

Prefer reuse, removal or no change before adding mechanisms.
Hide decisions likely to change. An abstraction must reduce what callers need
to know, not merely relocate code. See [module design](module-design-guide.md).

## Implementation

- Model valid states explicitly. Prefer direct control flow and exhaustive
  handling. Keep inputs, outputs and effects visible.
- Derive facts from their authoritative inputs. Keep necessary mutation local.
  Copy data only to establish ownership or isolation.
- Prefer native language and host mechanisms. Preserve their lifecycle and
  effect authority.
- Estimate worst-case work, allocation, retention, I/O and failure amplification
  before adding retries, queues or background work. Measure material cost claims.
- Explain non-obvious intent, constraints and trade-offs. Follow adopted
  formatting and complexity rules.

## Examples

Illustrative TypeScript; adapt to the actual contract.

### Represent valid states

~~~typescript
type Selection =
  | { kind: "selected"; id: string }
  | { kind: "unavailable"; reason: string };
~~~

The consumer cannot receive a selected result without its identifier.
Validate external data before constructing the result.

### Derive facts

~~~typescript
function isCurrent(observedAt: number, expiresAt: number, now: number): boolean {
  return observedAt <= now && now < expiresAt;
}
~~~

Use validated timestamps in the same units. Do not synchronize a second
freshness flag. Retain historical snapshots when required.

### Separate policy from effects

~~~typescript
function select(candidates: readonly Candidate[], policy: Policy): Selection {
  const match = candidates.find(candidate => policy.allows(candidate));
  return match
    ? { kind: "selected", id: match.id }
    : { kind: "unavailable", reason: "no eligible candidate" };
}
~~~

Here, Candidate and Policy represent validated domain contracts; allows is
a pure predicate. The caller owns host effects. Do not introduce a policy
interface unless there is a real boundary or variation.

### Revalidate before effects

~~~typescript
const result = await compute(signal);
if (signal.aborted || generation !== currentGeneration()) return;
publish(result);
~~~

Assume compute is settled, generation covers all revocable authority, and
the check and publication form a synchronous commit. If publication can
suspend, enforce authority at its actual effect boundary. Cancellation and
timeout alone do not prove settlement.

### Bound the resource itself

~~~typescript
function readBounded(fd: number, limit: number): Buffer {
  // The caller owns fd. Limit is a validated, practical byte cap.
  const output = Buffer.alloc(limit + 1);
  let used = 0;
  while (used < output.length) {
    const count = readSync(fd, output, used, output.length - used, null);
    if (count === 0) return output.subarray(0, used);
    used += count;
  }
  throw new RangeError("Input exceeds limit");
}
~~~

Use a cap that also accounts for concurrent allocation and transient memory.
For synchronous Node reads, each iteration progresses, reaches EOF or throws.
The owner closes the descriptor on every exit. A prior size check is not
sufficient for a changing input.

### Validate untrusted objects

~~~typescript
function ownValue(record: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}
~~~

This avoids invoking an ordinary getter, not arbitrary proxy effects.
Reject missing or invalid required fields before using the value.

### Verify the contract, not the implementation

~~~typescript
for (const select of implementations) {
  assert.deepEqual(select([], policy), {
    kind: "unavailable",
    reason: "no eligible candidate",
  });
}
~~~

This checks one shared guarantee, not complete substitutability. Exercise
valid and rejected inputs, backend-specific behavior and real effect boundaries.
Do not create extra implementations solely for a shared test.

## Bifrost application

- Routing policy selects; the host owns dispatch, credentials and settlement.
  Preserve explicit model and tier boundaries.
- Treat provider judgments, configuration and persisted data as trust
  boundaries. Keep policy ownership separate from observations.
- Prefer native cancellation and lifecycle mechanisms. Reject stale results;
  do not replay unsafe work or invent another retry owner.
- Follow the accepted ADRs, product contract and applicable module guidance.
  Generic design examples do not authorize a migration.

## Verification

For a critical contract, explain why each transition preserves the invariant.
Separate forbidden outcomes from progress under stated assumptions. Trace
authorization and missing, stale, early, late or duplicate feedback across owners.
Prove bounds at the actual resource or effect boundary; input-driven recursion
also needs a work or depth bound. Validate numeric representation, units and
derived arithmetic where they affect policy.

Select evidence that can disprove the claim. Use an event table or bounded
model when event order obscures a critical invariant. A model can expose
counterexamples, not establish production equivalence. Reuse existing boundary tests and
discriminating fault controls. Follow [testing coverage](testing-coverage.md)
and [developer tooling](dev-tooling.md).
