# Engineering patterns

Optional reference derived from Execution-Oriented Engineering (EOE v1.3.1).
Follow the [engineering guidance](engineering-guide.md) and its mandatory
contracts. Use the smallest technique that makes real work, decisions or
ownership clearer. These examples are independent TypeScript fragments, not
new framework APIs or migration instructions.

## Outcomes and control flow

**Railway (F#, Rust).** Use a typed outcome when expected rejection must pass
through several decisions without losing its reason. Prefer direct guards for
a short sequence; do not turn every function into a Result or catch defects as
expected failures.

~~~typescript
type Outcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "rejected"; reason: string };

function positive(n: number): Outcome<number> {
  return Number.isFinite(n) && n > 0
    ? { kind: "ok", value: n }
    : { kind: "rejected", reason: "invalid positive number" };
}

function choose(n: number): Outcome<"small" | "large"> {
  const result = positive(n);
  if (result.kind === "rejected") return result;
  return { kind: "ok", value: result.value < 10 ? "small" : "large" };
}
~~~

**Conditional execution (Bash, Perl).** Use short-circuit expressions for
simple independent predicates, or a guard when the selected path has effects.
Avoid truthiness for values where zero, false or empty are meaningful.
Do not combine several mutations in a Boolean expression.

~~~typescript
function eligible(enabled: boolean, remaining: number): boolean {
  return enabled && remaining > 0;
}
~~~

**Protected execution (Lua), resource ownership (Rust, Go).** Use a narrow
native try/catch for an expected recoverable operation; rethrow unexpected
failures. Use finally for owned cleanup. Avoid broad protection around
unrelated decisions, or a helper that weakens failure or cancellation semantics.

~~~typescript
async function readOptional<T>(
  read: () => Promise<T>,
  isMissing: (error: unknown) => boolean,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
~~~

**Decision and execution (Julia, Elm).** Represent a decision as a value when
it needs to be inspected, tested or used later. Use a switch for distinct
effect contracts, or an exhaustive typed table for actual interchangeable
behavior. TypeScript dispatch tables are not Julia multiple dispatch. Avoid
one-off tables that conceal straightforward control flow.

~~~typescript
type Decision = "rotate" | "skip";

function decide(size: number, limit: number): Decision {
  return size > limit ? "rotate" : "skip";
}

async function execute(
  decision: Decision,
  rotate: () => Promise<void>,
): Promise<void> {
  if (decision === "rotate") await rotate();
}
~~~

Assumes validated sizes in the same unit. If state or authority can change
between decision and effect, recheck it at the effect boundary.

## Composition and evaluation

**Composition and higher-order functions (Scheme, J, Haskell).** Use named
pure stages or a behavior argument for a stable seam. Native inference is
usually sufficient (Crystal, OCaml). Avoid generic pipelines, point-free
notation or currying when they obscure inputs or create needless allocations.

~~~typescript
function makeSelector<T>(accepts: (value: T) => boolean) {
  return (values: readonly T[]): T | undefined => values.find(accepts);
}

const firstPositive = makeSelector((value: number) => value > 0);
~~~

**Iteration and lazy evaluation (Haskell, Scala).** Use native find/some/every
for early termination. Use for-of for direct accumulation and explicit bounds.
A generator is useful when a consumer may stop early or values are expensive
to derive. Avoid lazy abstraction for small, fully consumed arrays; account for
single-use iterators, deferred exceptions and source lifetime.

~~~typescript
function* matching<T>(
  values: Iterable<T>,
  accepts: (value: T) => boolean,
): Generator<T> {
  for (const value of values) {
    if (accepts(value)) yield value;
  }
}
~~~

The owner bounds source work; a lazy filter alone cannot bound an unbounded
source. Use native iterator helpers only if the supported runtime and types
provide them. Prefer a direct loop on a measured hot path when beneficial.

**Streams and backpressure (Unix, Go).** Use native streams or async iterables
for incremental input when bounded buffering matters. Prefer the native
pipeline lifecycle for Node streams. Avoid streaming a small in-memory value
or assuming async iteration alone bounds total work, waiting or upstream
buffering.

~~~typescript
async function consume<T>(
  source: AsyncIterable<T>,
  record: (value: T) => Promise<void>,
): Promise<void> {
  for await (const value of source) {
    await record(value);
  }
}
~~~

This illustrates sequential consumption, not a complete cancellation or
deadline contract; the source and effect owner must enforce those bounds.

## State, data and cost

**State ownership (Smalltalk, Erlang).** Consolidate lifecycle facts that share
an owner; derive redundant flags. Use a union for exclusive lifecycle states,
not for unrelated conditions. Avoid replacing a simple predicate with a
state machine or changing observable omission, ordering or numeric semantics.

~~~typescript
type Availability =
  | { kind: "available" }
  | { kind: "cooldown"; untilMs: number };

function available(state: Availability, nowMs: number): boolean {
  return state.kind === "available" || nowMs >= state.untilMs;
}
~~~

**Minimum information and single-pass decisions.** Retain the first decisive
reason if that is all the contract needs, and reuse a lookup result. Avoid
scanning again or allocating intermediate collections. Do not omit other
reasons, nested fields or intermediate effects that callers observe.

~~~typescript
function firstFailure<T>(
  values: readonly T[],
  rejection: (value: T) => string | undefined,
): string | undefined {
  for (const value of values) {
    const reason = rejection(value);
    if (reason !== undefined) return reason;
  }
  return undefined;
}
~~~

**Data representation and reuse (C, Zig, Lisp).** Use consistent object shapes
and direct numeric operations in measured hot paths when they preserve
semantics. Choose indexed lookup when repeated search justifies building an
index. Memoize only stable, reusable computations with bounded retention,
correct keys and invalidation; avoid caching sensitive data or mutable
authority. Incremental aggregation must preserve arithmetic, order and
invalidation semantics. Batch work only when bounded size, latency and
failure contracts permit it. Measure before specializing representations;
do not add parallel structures or rely on speculative JIT optimizations.

## Semantic vocabulary

Prefer established names when they convey a real, local contract:

| Name | Use | Avoid |
| --- | --- | --- |
| `identity`, `noop` | Genuine identity transform or intentional no-operation at a uniform seam. | Wrapping a direct value or hiding an unhandled effect. |
| `expect`, `panic` | A proven internal invariant with explicit containment; use a repository-appropriate assertion. | Normal rejection, untrusted input, or host termination. |
| `unwrapOr`, `unwrapOrElse` | An existing typed outcome with a valid fallback; evaluate expensive fallbacks lazily. | Masking defects or inventing a Result framework for native `??`. |
| `tap` | A clearly named observation that preserves the value and has defined failure behavior. | Hidden policy, mutation or sensitive logging in a transformation. |
| `ensure`, `defer`, `once` | A real cleanup or single-execution contract. | Replacing native finally or pretending a closure guarantees concurrency safety. |
| `fold`, `partition`, `pipe`, `compose` | A familiar operation that makes data flow clearer. | An extra DSL, intermediate work or obscure control flow. |

Select patterns on their merits, not their language of origin. Small
independent improvements can be combined when the resulting behavior and
cost are verified. A pattern count, shorter source or synthetic microbenchmark
does not establish engineering quality.
