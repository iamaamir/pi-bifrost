# ADR status index

This index lists every architecture decision record (ADR) tracked in this repository. A fresh clone contains exactly these documents. A local checkout can contain more files that Git does not track; those files are not public decisions and are not described here.

A status describes the decision recorded in the ADR. It does not prove that current code behaves as written. Proposed records do not approve implementation.

| ADR | Status |
| --- | --- |
| [0001 Dual classifier](adr/0001-dual-classifier.md) | Unknown: the document has no status marker |
| [0002 Subprocess classifier invocation](adr/0002-subprocess-classifier.md) | Unknown: the document has no status marker |
| [0003 Probe runtime fallback](adr/0003-probe-runtime-fallback.md) | Unknown: the document has no status marker |
| [0004 Thinking-level routing](adr/0004-thinking-level-routing.md) | Proposed |
| [0005 Reliability store](adr/0005-reliability-store.md) | Accepted |
| [0006 Default config](adr/0006-default-config.md) | Accepted; the runtime-layer premise is superseded |
| [0007 Decision traces](adr/0007-decision-traces.md) | Accepted for the narrowed M0b scope; the wider proposal is deferred |
| [0008 Direct-rule fallback chains](adr/0008-direct-rule-fallback-chains.md) | Proposed |
| [0009 Config linter](adr/0009-config-linter.md) | Proposed |
| [0010 Classifier confidence](adr/0010-classifier-confidence.md) | Proposed |
| [0011 Routing scenario corpus](adr/0011-routing-scenario-corpus.md) | Proposed |
| [0012 Failure taxonomy](adr/0012-failure-taxonomy.md) | Proposed |
| [0013 Competitive positioning](adr/0013-competitive-positioning.md) | Proposed |
| [0014 Cross-host portability](adr/0014-cross-host-portability.md) | Proposed |
| [0015 Pinned ephemeral](adr/0015-pinned-ephemeral.md) | Accepted |
| [0019 Session-sticky routing](adr/0019-session-sticky-routing.md) | Proposed |
| [0021 Explicit tier fallback boundaries](adr/0021-explicit-tier-fallback-boundaries.md) | Accepted for the strict tier-boundary slice |
| [0023 Bounded allowance recovery](adr/0023-bounded-allowance-recovery.md) | Accepted and implemented |
| [0024 Provider usage and rate pauses](adr/0024-provider-usage-and-rate-pauses.md) | Accepted |
| [0025 Automatic first-use configuration save](adr/0025-automatic-first-use-configuration-save.md) | Accepted, with an amendment for background probes |
| [0026 Pre-dispatch sign-in eligibility](adr/0026-pre-dispatch-sign-in-eligibility.md) | Accepted and implemented, default off |
| [0027 Quality gates](adr/0027-quality-gates.md) | Accepted |
| [0030 Native Auto model failover](adr/0030-native-auto-failover.md) | Accepted for the narrow native Auto path; release qualification pending |
| [0031 Apply Dimout before affinity](adr/0031-dimout-allowance-pressure.md) | Accepted design; delivery qualification pending |
| [0032 Distributed verification with revision-bound receipts](adr/0032-distributed-verification.md) | Proposed; implementation delivered, historical hosted timing recorded, independent review and corrected-revision qualification pending |

## Numbers without a published ADR

Numbers 0016, 0017, 0018, 0020 and 0022 have no ADR tracked in Git. Tracked documents that mention these numbers record historical context. The referenced decisions are unavailable here, so this repository cannot verify their content or authority. Do not treat a mention as access to a decision or as proof of acceptance. Local-only files are outside this index, and a collision among them has no public effect. Private renumbering remains an owner decision.

The repository ignores new files under `docs/adr/`. Adding a public ADR requires tracking the file explicitly. This index covers tracked ADRs only.
