## Pi-Bifrost CI

> **PR confidence: 🟢 VERIFIED CHECKS (required checks only)** · 🟩 157 passed · 🟥 0 failed · 🟨 0 blocked · ⬜ 0 missing · ⏳ 1 deferred
> **Scope: Pi + fake providers; live providers not tested; PRD coverage partial.**
> **Workflow result: 🟢 PASS** · Passing checks alone do not clear required acceptance cases.

SHA `715b9cf` · Run `49139426839` · Attempt `1` · Workflow attempt duration: unknown · Profile: `deterministic` · [Workflow run](https://github.com/iamaamir/pi-bifrost/actions/runs/49139426839) · [Artifacts](https://github.com/iamaamir/pi-bifrost/actions/runs/49139426839#artifacts)

### Individual release checks

| Required gate | Status |
| --- | --- |
| Preflight | 🟩 PASS |
| Unit tests | 🟩 PASS |
| Typecheck | 🟩 PASS |
| Router build | 🟩 PASS |
| Pi integration | 🟩 PASS |
| Pi UI | 🟩 PASS |
| Reliability UI | 🟩 PASS |

### CRAP analysis

- Current successful measurement (rev `715b9cf1c8962e2e007831580379010c301fb295`, 2026-12-13): 133/2684 flagged at or above 30 (5%); max 2203
- Trend: 2 snapshots 2026-10-14 → 2026-12-13: flagged 113 → 133 (+20), drifting up.

```text
CRAP trend (threshold 30)

Date (UTC)        Rev       Thr  Functions  Flagged  Share   Max      Δ flagged
----------------  --------  ---  ---------  -------  ------  -------  ---------
2026-10-14 09:50  6fec456    30       1517      113    7.4%     6051          -
2026-12-13 17:23  715b9cf    30       2684      133      5%     2203        +20

2 snapshots 2026-10-14 → 2026-12-13: flagged 113 → 133 (+20), drifting up.
```

### Action needed

- No failed, blocked, or missing required cases were recorded.

<details>
<summary>Full issues, provenance, deferred work, and evidence paths</summary>

### Full issue details

No failed, blocked, or missing required cases were recorded.

### Provenance and limits

- Commit: `715b9cf1c8962e2e007831580379010c301fb295` · Run: `49139426839` · Attempt: `1` · Workflow attempt duration: unknown (attempt start to terminal update); acceptance phase: 46.4 s.
- Source revision: start `715b9cf1c8962e2e007831580379010c301fb295`; end `715b9cf1c8962e2e007831580379010c301fb295`. Fingerprints: match; changedDuringRun: false.
- Live providers were not run by deterministic CI. Fake-provider results cover only their named cases; they do not establish support for every provider or a flake-free rate.
- Deferred cases: `deferred:r13:stable-versioned-api` (stable public API contract).
- This report describes recorded checks for one commit. The PR controls the workflow producer and test code, so review those changes before relying on the result. It is not a probability of correctness or a claim that all product requirements are covered.

</details>


### Admission prerequisites

- Complexity: success
- Static analysis: success
