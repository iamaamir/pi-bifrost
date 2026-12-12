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

## Judgment examples

These examples illustrate decisions, not patterns to copy mechanically.

| Situation | Prefer | Preserve |
| --- | --- | --- |
| A policy result has several mutually exclusive outcomes | A discriminated union rather than unrelated optional flags. | Wire compatibility; validate unknown input before narrowing. |
| A decision depends on data freshness | Compute freshness from its timestamp and the current time. | Historical snapshots when the contract requires them. |
| Multiple strategies share an interface | Test a common observable contract, not only matching signatures. | Different provider capabilities and error semantics. |
| A request completes after configuration changes | Check current authority before publishing or dispatching. | Cancellation and settlement ownership; do not repeat unsafe effects. |
| An input stream can grow while read | Bound actual bytes consumed and allocated during the read. | EOF, progress, over-limit rejection and cleanup; metadata is not a bound. |
| An untrusted object contains accessors or proxies | Inspect and validate without invoking getters; contain inspection errors. | Reject invalid data before it enters trusted policy. |
| A timed-out operation can still finish | Reject late results; settle or retain explicit ownership of outstanding work. | Host-owned retry and cancellation; no duplicate completion. |

## Verification

For a critical contract, explain why each transition preserves the invariant.
Separate forbidden outcomes from progress under stated assumptions. Trace
authorization and missing, stale or duplicate feedback across owners.
Prove bounds at the actual resource or effect boundary; input-driven recursion
also needs a work or depth bound. Validate numeric representation, units and
derived arithmetic where they affect policy.

Select evidence that can disprove the claim. A model can expose counterexamples,
not establish production equivalence. Reuse existing boundary tests and
discriminating fault controls. Follow [testing coverage](testing-coverage.md)
and [developer tooling](dev-tooling.md).
