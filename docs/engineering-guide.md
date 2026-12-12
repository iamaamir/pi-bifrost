# Engineering guidance

Optimize in this order: safety, predictable performance, developer experience.
Prefer obvious code over clever code and the simplest sufficient system over
the smallest diff. These principles guide design; justify deviations with
concrete constraints or evidence. Mandatory safety contracts are not optional.

## 1. Local reasoning

Make a function understandable without mentally executing the system.
Keep related decisions together. Prefer small scopes, meaningful names and
explicit units. Do not introduce temporal coupling or hidden dependencies.

~~~typescript
function isEligible(remaining: number, required: number): boolean {
  return remaining >= required;
}
~~~

Inputs use the same validated unit. The decision needs no mutable global
configuration or hidden clock.

## 2. Explicit data flow

Make inputs, outputs and side effects explicit. Separate pure decisions from
I/O. Pass the facts needed for a decision, not a service container or unrelated
application state. Use precise types and discriminate mutually exclusive outcomes.

~~~typescript
type Selection =
  | { kind: "selected"; id: string }
  | { kind: "unavailable"; reason: string };
~~~

Validate unknown input before constructing domain values. Preserve external
wire contracts rather than forcing internal types onto them.

## 3. Minimal mutable state

Prefer immutable values and pure computations. Derive facts when possible.
Keep necessary mutation local, intentional and short-lived. Avoid shared
mutable state and redundant synchronization.

~~~typescript
function isCurrent(observedAt: number, expiresAt: number, now: number): boolean {
  return observedAt <= now && now < expiresAt;
}
~~~

Use validated timestamps in the same units. Do not maintain a second freshness
flag. Retain snapshots when their historical value is part of the contract.

## 4. Single source of truth (DRY)

Assign each fact, invariant and policy one authoritative owner. Do not
reimplement policy in diagnostics, presentation or adapters.
Share knowledge, not merely similar syntax. Small duplication is preferable
to coupling independent responsibilities.

A status view reports the owner's decision; it does not calculate a second
decision. Derived values remain consistent with the selected snapshot.

## 5. Direct control flow

Prefer linear execution, early returns and exhaustive handling of known states.
Avoid unnecessary callbacks, dynamic dispatch and indirection.
Use iteration and selection primitives when they make the actual work clearer.

~~~typescript
function select(candidates: readonly Candidate[]): Selection {
  const match = candidates.find(candidate => candidate.eligible);
  if (!match) return { kind: "unavailable", reason: "no eligible candidate" };
  return { kind: "selected", id: match.id };
}
~~~

Candidate represents validated data. Use a state machine when the behavior
has real lifecycle states, not as a substitute for straightforward branching.

## 6. Justified abstractions (SOLID)

An abstraction must reduce what callers need to know. Hide decisions likely
to change. Prefer reuse, removal or no change before adding mechanisms.

- Single responsibility: separate decisions that change independently.
- Open/closed: extend stable contracts for actual variation, not hypothetical needs.
- Substitution: preserve common observable guarantees, including failures
  and cancellation; expose genuine capability differences.
- Interface segregation: expose only operations and facts consumers need.
- Dependency inversion: keep reusable policy independent of host effects.

Do not add an interface, generic helper, class or adapter just to follow a
pattern. Extract cohesive behavior, not arbitrary fragments of a function.
See [module design](module-design-guide.md) for architectural contracts.

## 7. Native capabilities first

Use standard language, runtime and host facilities when they satisfy the
contract. Do not recreate their lifecycle, cancellation, retry or error handling.
Verify uncertain specifications against running code. Use disposable prototypes
when useful; do not promote them into production without review.

~~~typescript
const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);
await operation(signal);
~~~

Use this only where the runtime supports the APIs and the operation honors
cancellation. Timeout bounds the signal's deadline, not the operation's
settlement. Reuse an existing deadline owner rather than add a second one.

## 8. Explicit effect authority

Apply design by contract: define valid inputs, invariants, results and failure
effects. Enforce critical contracts at the owning boundary before unsafe effects.
Identify who may start, cancel, publish and settle work. Revalidate revocable
authority after suspension.

~~~typescript
const result = await compute(signal);
if (signal.aborted || generation !== currentGeneration()) return;
publish(result);
~~~

This assumes compute has settled, generation covers all relevant authority,
and publication is a synchronous commit. Otherwise validate at the actual
effect boundary. Reject stale, late and duplicate completions.

Await or return owned promises. Detached work requires an explicit owner,
failure handling, cancellation and cleanup. Discarding a promise with void
does not provide any of these guarantees.

## 9. Bounded resources

Bound input-driven work, recursion, queues, retries, concurrency, memory and
retention at their owners. Distinguish bounds on bytes, execution and waiting.
Define termination or progress assumptions. Validate numeric units, finite
values, safe integers and arithmetic bounds before allocating or acting.

~~~typescript
function readBoundedRegularFile(fd: number, limit: number): Buffer {
  let output = Buffer.alloc(Math.min(4096, limit + 1));
  let used = 0;
  while (true) {
    if (used === output.length) {
      if (used > limit) throw new RangeError("Input exceeds limit");
      const next = Buffer.alloc(Math.min(limit + 1, output.length * 2));
      output.copy(next, 0, 0, used);
      output = next;
    }
    const count = readSync(fd, output, used, output.length - used, null);
    if (count === 0) return output.subarray(0, used);
    used += count;
    if (used > limit) throw new RangeError("Input exceeds limit");
  }
}
~~~

The caller verifies a regular-file descriptor and a nonnegative safe integer
limit within the allocation budget, including growth and concurrent reads.
The caller closes the descriptor on every exit. This bounds bytes, not elapsed
time; even regular-file I/O can stall. For potentially blocking input, use
the appropriate native cancellation or deadline owner. Do not default to
synchronous I/O. File metadata alone does not bound a changing file.

## 10. No unnecessary defensive code

Validate external input and independent trust or persistence boundaries.
Use narrow trusted types inside the owner. Do not repeat checks without a
new failure mode. Distinguish expected rejection from an internal invariant
failure. Contain unexpected failures before unsafe effects; do not hide
defects behind defaults, fallback or broad catches.

When compiler or lint diagnostics expose a contract gap, fix the gap:

| Diagnostic | Correct decision |
| --- | --- |
| Indexed value may be absent | Prove presence or handle absence at the owner. |
| Optional field is incompatible | Distinguish omission, explicit undefined, zero, false and empty values. |
| Unsafe value or assertion | Accept unknown at ingress and narrow through validation. |
| Redundant Boolean conversion | Remove only when equivalent; preserve intentional truthiness conversion. |
| Floating promise | Await, return or transfer ownership explicitly. |

~~~typescript
// Avoid: const selected = candidates[index]!;
const selected = candidates[index];
if (selected === undefined) return { kind: "unavailable", reason: "invalid index" };
~~~

Use the contract's actual rejection behavior. Do not fabricate fallback data,
add assertions or suppress diagnostics solely to pass a check.

~~~typescript
const patch = timeoutMs === undefined ? {} : { timeoutMs };
~~~

Use omission only when the contract defines it as absence. Do not replace
zero with a default or silently change the meaning of explicit undefined.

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

This avoids ordinary getters, not arbitrary proxy effects. Treat inspection
failure as invalid input where the contract permits it. Preserve meaningful
failure distinctions. Reject invalid required fields before trusting the data.

Follow [developer tooling](dev-tooling.md). Do not widen APIs, weaken tests,
alter discovery or relax quality policy to clear diagnostics.

## 11. Understand execution cost

Estimate worst-case work, allocation, copies, retention and I/O. Account for
frequency, concurrency and failure amplification. Measure material claims;
do not optimize hypothetical bottlenecks.

~~~typescript
const ids: string[] = [];
for (const candidate of candidates) {
  if (candidate.eligible) ids.push(candidate.id);
}
~~~

A private mutable accumulator avoids copying the growing collection on every
iteration. The input collection is already bounded. Do not mutate caller-owned
values or remove a copy that provides necessary isolation.

## 12. Observable behavior and evidence

Make accepted decisions, rejection reasons and relevant transitions observable.
Diagnostics report facts, not authority; exclude sensitive content.
Document non-obvious intent, invariants and trade-offs. Preserve public-contract
JSDoc. Remove stale comments and comments that merely narrate code.

Explain why critical transitions preserve the invariant. Separate forbidden
outcomes from progress under stated assumptions. Trace missing, stale, early,
late and duplicate feedback across owners. Use a bounded model or event table
only when it resolves real uncertainty.

Choose evidence that could disprove the claim. Test the actual boundary,
including valid, invalid and limit cases. Use fault controls that demonstrate
the assertion detects the violation.

~~~typescript
for (const select of implementations) {
  assert.deepEqual(select([]), {
    kind: "unavailable",
    reason: "no eligible candidate",
  });
}
~~~

This tests one shared guarantee, not complete substitutability. Preserve
implementation-specific tests. Models and helper tests do not replace
required real-boundary evidence. Follow [testing coverage](testing-coverage.md).

## Bifrost application

- Keep routing and reusable policy separate from Pi effects. Preserve the
  authoritative resolver, resolve-only SDK, explicit model/tier boundaries
  and host ownership of dispatch, credentials, persistence and settlement.
- Validate provider judgments, configuration and persisted state. Distinguish
  observations from authoritative policy and current eligibility.
- Use native lifecycle and cancellation mechanisms. Never assume a timeout
  settled work, replay unsafe requests or invent another retry owner.
- Preserve product and ADR contracts. Apply deterministic formatting and
  quality rules as adopted. Generic examples are not migration authority.

[AGENTS.md](../AGENTS.md) defines mandatory engineering contracts.
