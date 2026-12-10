# 0030 — Native Auto model failover

## Status

**Accepted for the narrow native Auto path; release qualification pending.** Owner-delegated adjudication is recorded in [#230](https://github.com/iamaamir/pi-bifrost/issues/230#issuecomment-7201144139). This decision adds a separate configurable exception to the no-replay rule. [ADR 0023](0023-bounded-allowance-recovery.md) retains the terminal allowance contract; [ADR 0024](0024-provider-usage-and-rate-pauses.md) retains provider pause ownership. Acceptance of this decision is not permission to merge or extend recovery beyond its proof. The release still requires current compatibility, safety evidence and independent review.

## Context

The research at [816281e](https://github.com/iamaamir/pi-bifrost/commit/816281e4b2b3f2773d9e307e37caab5f7c30464f) reports 22 passing characterization/composition experiments. They demonstrate host and owner feasibility, not a production transition. The review requires proof at the registered adapter. Pi's native retry and compaction may both route as retry, while its retry count resets on successful assistant responses. A failure category is not permission to dispatch.

## Decision

- Auto only; `reliability.failover` defaults to true. Explicit false or disabled reliability takes precedence. Physical, pinned, explicit model bindings and resolve-only APIs retain their existing semantics.
- Use Pi's native failed-generation retry opportunity; do not initiate, schedule, sleep for, or extend retries. Require exact persisted failed attempt, empty output, exact omission and unchanged authorized user boundary. Reject compaction, partial output, cancelled, local and unproven attempts. Preserve same-model host behavior when failover is off.
- Preserve original route intent, tier and fallback boundaries; do not rerun classification or consume overrides. An explicit tier may recover only within its originally selected requested tier. Never revive a failed or excluded model via affinity or sticky degradation. The attempted physical identities are scoped to the original user boundary; frozen routing authority and normal eligibility bound candidate changes. No independent configurable retry count. The host budget, exact original user boundary and finite eligible identities bound model changes; a later user turn is a separate authority.
- Confirm old model and provider settlement through existing owners before new admission; never mutate receipt identity. For a proven native retry, consume the exact failed entry's qualified deferred inferred rate evidence through the existing short-pause owner before choosing an alternate. Stop if persistence or authority cannot be confirmed; do not promote contradictory, stale or unqualified diagnostics. Revalidate authority and cancellation after asynchronous effects; cleanup only owned resources. A failed write or rejected admission stops without alternate dispatch. V1/V2, provider pauses and provider/model leases remain owned by their existing components. Use the attributable failure evidence and action-authority boundaries delivered in [PR #362](https://github.com/iamaamir/pi-bifrost/pull/362) for [#349](https://github.com/iamaamir/pi-bifrost/issues/349). That change merged at `b55a9f5`; its compatibility deferral does not waive this decision's verification requirements.
- Existing affinity promotion uses confirmed successful settlement and original automatic origin. Retain normal continuation stickiness on the new model after a successful switch. A successful alternate may continue on that model through tool use. Changed-model recovery after committed tool activity is excluded; any future expansion needs separate adjudication and registered-path proof.
- Preserve existing terminal allowance behavior and its explicit setting under ADR 0023. No expansion of terminal continuation or combined extra retries; do not remove proof/ownership machinery without parity and an approved retirement contract.
- The internal `failover.ts` is a small host-neutral decision boundary; the Pi adapter proves lineage and the existing owners perform effects. No new effectful SDK API, parallel resolver, persistence, classifier or retry engine.

- No feature-discovery advisory (#488). Retain factual failure and recovery notices. Default change approved in [#502](https://github.com/iamaamir/pi-bifrost/pull/502).

## Verification and release

The registered-adapter delivery evidence at [`0a5e98c`](https://github.com/iamaamir/pi-bifrost/commit/0a5e98c9f54f7edfe3adcf4399d2e1e9a882a965) establishes the following tested boundaries:

- The host retry switch and budget bound alternate selection. Provider-layer retries do not create independent Bifrost admissions. Explicit model and tier restrictions, prior attempt exclusion, and automatic affinity remain in force.
- Confirmed settlement, lifecycle revalidation, provider claim ownership, and exact persisted omission precede alternate admission. Five targeted fault controls detect invalid projection, duplicate settlement, queued work, an unconfirmed V1 state write, and missing alternate affinity promotion.
- A successful alternate can continue through a tool call on the same model. A failed post-tool generation cannot select another model. Partial output and native-plus-terminal retry stacking do not authorize a model switch or extra terminal retry.
- Actual overflow compaction cannot authorize a model switch. The V1 fixture continues on its original model; the V2 fixture stops with the existing user-boundary/receipt restriction, identically with failover on and off, without alternate admission or leaked model leases. [#415](https://github.com/iamaamir/pi-bifrost/issues/415) tracks same-model V2 compaction availability independently; no expanded continuation authority is approved here.

[Verification](https://github.com/iamaamir/pi-bifrost/actions/runs/46372033201) and [campaign and compatibility jobs](https://github.com/iamaamir/pi-bifrost/actions/runs/46372033243) passed on that revision. That historical compatibility workflow exercised Pi 1.3.0 and 1.4.0. [#384 / PR #428](https://github.com/iamaamir/pi-bifrost/pull/428) has since delivered coherent installed-family qualification for Pi 1.0.1, 1.3.0 and 1.4.0. PR #360 extends the same opt-in matrix to the registered Auto failover and continuation suites. The first expanded run at `5442a32` failed in CLI-dependent tests with `spawn pi ENOENT` on all three versions; the registered native policy cases using the installed absolute executable passed. The corrected executable lookup must be verified by a fresh full matrix. No full failover compatibility verdict is claimed until then. The historical #362 deferral is not a blanket waiver.


Release qualification requires the registered Auto baseline with host retries on and off, the changed-model path using production owners and the accepted evidence/action boundary, and discriminating failure controls for settlement/admission, authority, cancellation, candidate exhaustion, projection and affinity. Include native failover compatibility on every supported host, existing allowance regressions, content-free notices/logs, unchanged installed resolve-only API, and all existing static, complexity, head/merge, UI and release gates. Independent Axiom review and applicable Prism review remain required. No gate waiver.

If exact native opportunity or owner transition cannot be established, stop and retain existing behavior rather than build another retry engine.

## Amendment 2026-12-10 — single supported host

[#544](https://github.com/iamaamir/pi-bifrost/issues/544) retires the
multi-version compatibility matrix. "Every supported host" is now exactly the
one version pinned in `package.json`; at this amendment that is Pi 1.9.0. The
compatibility runs recorded above remain evidence for the revisions and versions
they name and do not qualify 1.9.0. Native failover qualification at the pinned
host is the ordinary `pinned-pi-integration` gate plus this decision's required
fault controls and release gates. This amendment changes no recovery authority,
proof condition or gate.
