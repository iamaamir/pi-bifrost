---
name: configure-bifrost
description: Compose and safely apply Pi-Bifrost routing configuration from a plain-language goal — pick tiers and strategies for cheap coding, strong reasoning, review or multi-agent workflows, cost limits, and subscription-only preferences. Use when asked to configure Bifrost for my workflow, optimize Bifrost routing for cost or quality, set up model tiers from my available models, prefer subscription models and avoid metered fallback, improve or explain my current routing config, create a quality-first, budget-conscious, or multi-agent routing policy, configure Dimout, or update allowance readings.
---

# Configure Bifrost

Turn a routing goal in plain language into a **valid, reviewed, ordinary
`bifrost.json`**. Bifrost owns the primitives, validation, and write safety. You
own the goal, the composition, and the explanation.

You never invent configuration fields, models, prices, or guarantees. If the
goal needs something Bifrost does not do, say so.

## Workflow

1. **Read the goal.** Extract: primary objective (quality, cost, latency,
   reliability, continuity), kind of work (coding, review, debugging,
   architecture, routine automation), model preferences and restrictions,
   billing constraints, and how much routing flexibility is wanted. If the
   request already answers these, do not ask anything.
2. **Inspect before proposing.** Call `bifrost_config` with
   `{"operation":"inspect"}`. This returns the real model inventory with exact
   `provider/id` keys, cost and context metadata, the config layers with their
   precedence, the current effective policy, and current restrictions. Never use a model id from memory or from documentation. When the
   inventory is long, repeat inspect with `"provider": "<id>"` to list one
   provider's models, and page further with `"offset": 40`, then `80`, and so
   on; the filter and offset only narrow what is reported. Inspect also reports
   effective classifier runtime state, configured state, backend, and any
   legacy-state conflict; use runtime state, not `classifier.enabled` alone,
   when describing whether classification is active. It reports each provider's
   sign-in state too. A provider marked `invalid` cannot route, and Pi may hide
   its models from the inventory entirely: do not put a tier on it unless the
   user has said they will sign in again first, and say what you avoided.
   `not_configured` providers cannot route at all.
3. **Preserve existing policy while composing.** See
   [references/configuration-reference.md](references/configuration-reference.md)
   for the fields, strategies, and worked examples. Start from the user's
   current source and effective config. Keep existing tiers, rules, classifier
   settings, and fallbacks unless the stated goal needs a specific change.
   Do not flatten inherited settings from other layers unless the user asks.
   Prefer a focused `patch` over a complete `candidate`. `patch` deep-merges:
   nested objects merge key by key, so changing `classifier.minConfidence`
   keeps every other classifier setting in that source, and changing one tier
   in `models` keeps the other tiers. Arrays and scalars replace the whole
   value, and `null` is stored as a value. A patch cannot delete a nested key
   by leaving it out: use top-level `remove`, or a `candidate` that omits it,
   when the user asks for a removal.

   A valid candidate can still discard unrelated policy. After `check`, compare
   every reported replacement/removal and the effective before/after values
   with the user's goal. Restore any unrelated tier, rule, classifier setting, or
   fallback that disappeared. If you cannot tell whether a removal is
   necessary, ask; do not present it as an assumed tradeoff. A passing check
   proves validity, not that the candidate matches the goal.
4. **Check the candidate.** Call `bifrost_config` with
   `{"operation":"check", ...}`. Fix every reported error. Check reports the
   effective classifier backend and whether classification is enabled for
   this session. Malformed authored criteria fail check; missing criteria are
   required only for the direct backend that is actually enabled. Config
   `classifier.enabled=false` overrides a legacy saved `true`. A legacy saved
   `false` against config `true` pauses classification until the user chooses
   `/bifrost classifier on` or `off` for this session. Use the reported runtime
   state; never treat a legacy value as current approval to send prompts.
   Read warnings, pool references, and `newlyEligibleModels` before showing
   anything to the user. A `config.provider_auth_invalid` or
   `config.provider_auth_not_configured` warning means a tier you are adding
   will fail on its first routed turn even though check returns `ok`: report it,
   and either move that tier to a provider whose sign-in resolves or ask the user
   to sign in before applying. Never apply such a tier silently.

   When a provider's sign-in state is `unknown`, or the user asks for proof that
   a tier really answers before you apply it, the check can run a live probe:
   one primary probe per model the candidate can select, without session
   fallback. Show the requested token budget and resource caveats from the
   check report: the host may raise or omit the limit, transport may retry,
   and charges may apply. When the host shows its own confirmation dialog, do
   not repeat those caveats in conversation; state the plan in one line.
   Plain check never probes;
   it reports `probePlan` with the exact
   models and count a probe would cover, plus `probeSkipped` for models the
   host leaves out of this session. Show that plan to the user, and only
   then repeat check with `"probe":true`. In the TUI the host asks for a second,
   explicit confirmation before sending anything; if the user declines, nothing
   is sent. On a host with no dialog (RPC or headless) your `"probe":true` is
   the authorization, so never pass it before the user agrees in the
   conversation, and say plainly that you asked for it. Report each model's
   outcome. A `config.probe_failed` warning means that model did not answer on
   this run; it is one observed result, not proof it always fails, and it does
   not block the write, so say what failed and let the user decide. A probe
   that reports fewer outcomes than `probePlan` leaves the rest unverified, not
   passing; a model in `probeSkipped` was never asked.

   Probe targets the effective model pools and the effective direct-model
   rules, including a rule supplied by `.pi/bifrost-routes.json` rather than
   inline `rules`. The plan is a safe superset, not a proof of reachability: a
   direct rule shadowed by an earlier match can still be listed, because the
   check does not solve regex reachability. Say so if the user asks why a model
   they never see selected appears in the plan. A rule whose pattern routing
   refuses to compile is not listed and is not probed. Models whose provider's
   stored sign-in does not resolve for
   this session are listed in `probeSkipped` and are not probed; they are
   skipped, not reported as probe failures. A skipped model was never asked, so
   it proves nothing about reachability. Do not treat it as probed or as failed.
5. **Preview routing outcomes.** Call `bifrost_config` with
   `{"operation":"preview", ...}` and 2–5 representative prompts drawn from the
   user's real work. To preview current disk configuration, omit candidate and patch. Preview is offline: it sends nothing anywhere. Read each
   requested tier, selected tier/model, and fallback reason. Keep empty
   inherited tiers: they can be intentional no-route boundaries. Do not fill,
   filter, or invent fallbacks to make a preview succeed.
6. **Explain impact and tradeoffs.** Name changed tiers and model pools, rule
   additions/removals, classifier changes, and fallback changes. Explain why
   each removal or broad behavior change is necessary. If any existing setting
   must be replaced, say so before approval. Do not present a summary as the
   complete config or claim unchanged policy when values changed. No JSON dump
   unless the user asks. These instructions guide the model; they do not enforce
   its choices. Verify the proposed candidate and the approval summary instead
   of claiming the model will preserve settings.
7. **Ask, then apply.** Get explicit approval in the conversation, then call
   `bifrost_config` with `{"operation":"apply", "proposalHandle":"..."}` using
   the session-local handle from the latest successful check. Pass no candidate
   or other fields with the handle. The tool retains the candidate and all stale
   guards; a later successful check replaces the handle, but a failed check does not.
   Never use an earlier handle for a different candidate. For exact changes within the current 2,000,000-character
   approval bound, the tool shows a concise impact summary first. Larger exact
   changes fail closed before the dialog; no summary is shown and nothing is
   written. Do not retry or split the same proposal into multiple writes to evade
   the bound. Ask the user to narrow the change, then check and seek approval again.
   The user may apply the summary explicitly with `a`, or choose `d` to
   inspect every exact change page before applying. State clearly that summary
   approval does not mean the user inspected every value. The exact view is
   sequential; `n` advances, `p` returns, `b` returns to summary, and `a` applies
   from the final exact page. Escape cancels and writes nothing. A cancelled or
   declined dialog is not an apply; report it as cancelled/declined. Classifier
   enable/disable commands are session-only; an explicit `on` choice validates
   the effective backend and may send current prompt text to that backend. Tell
   the user before recommending that choice. The approval dialog also rechecks
   classifier runtime state while open. If the summary flags classifier, rules,
   model pools, or fallbacks, explain those impacts in conversation too.
   Never apply without the user's agreement or after check reports an error. RPC and other
   non-TUI sessions return `approval_required` without writing. In that case,
   ask the user to re-check and approve in a TUI session. Keep the proposal
   unchanged and do not bypass this gate with shell tools.

`check`, `preview`, and `apply` all take the same candidate form:

```json
{ "operation": "check",
  "source": "project",
  "patch": { "default": "implement", "models": { "implement": ["provider/cheap-model"] } },
  "remove": ["tierPolicies"] }
```

- `source`: `project` (`.pi/bifrost.json`, default), `workspace`
  (`./bifrost.json`), or `user` (`~/.pi/agent/bifrost.json`).
- `patch`: fields to deep-merge into the selected source; nested objects merge,
  arrays and scalars replace.
- `candidate`: the complete new content of the selected source (mutually
  exclusive with `patch`).
- `remove`: top-level fields to delete; only with `patch`.

## Rules that change what you can propose

**User, workspace, and project layers merge.** The bundled extension
`bifrost.json` is an init template, not a runtime layer. Scalar runtime defaults
come from code, and built-in rules apply only when no source or route file
provides them. Consequences:

- Custom tier names add no bundled baseline tiers. A candidate that lists only
  `orchestrator`, `implement`, and `review` contributes those tiers; tiers
  inherited from other writable layers remain in the merged configuration.
- `default` must name a tier that exists in the merged config.
- Every key of `categoryStrategies` must exist in the merged `models`.
- Built-in `rules` route to `quick`, `general`, and `frontier` when no source
  rules are configured. A policy with custom roles should supply its own `rules`,
  or the user's review prompts will fall back to the default tier.
- A file-based `.pi/bifrost-routes.json` (or `./bifrost-routes.json`) overrides
  `rules` entirely while it exists. `inspect` reports it.

**A proposed source changes only what the user asked for.** Use `patch` to set
named fields; nested objects merge, so other sources, unrelated keys, and
sibling settings inside a touched object stay untouched. `apply` writes exactly
one source atomically, and reports the exact paths it adds, replaces, and
removes.

**Only claim what Bifrost does.** Read
[references/configuration-reference.md](references/configuration-reference.md)
before describing behavior. In particular:

- Bifrost enforces no spending cap. Economic settings are declared or estimated
  facts that inform routing; they are not a budget.
- Price metadata cannot predict cost per successful task and does not prove
  savings. Say "cheaper per token for the models you have", never "guaranteed
  cheaper".
- Bifrost does not manage provider prompt caches and cannot promise cache reuse.
  Session affinity keeps a proven same-tier model for continuity, but it stays
  inside the tier that resolved last and does not cross tiers.
- Preview is not execution. No prompt is sent, no model is called, no classifier
  runs.
- Auto affinity, reliability v2, and allowance recovery have their own limits;
  do not present them as general guarantees.

**Uncertainty is normal.** When the catalog metadata cannot tell you which model
is better, use the user's stated preference, or a defensible conservative default
(the model the user already pays for, or the stronger model for the riskier
role), and say what you could not determine.

## Composing a policy

Pick the shape from the goal, then the smallest set of primitives:

| Goal signal | Shape |
| --- | --- |
| Fixed roles (orchestrator, implementer, reviewer) | One tier per role and explicit routing rules; retain the current classifier unless the user asks to replace its judgment with fully specified rules |
| "Cheap by default, strong when it matters" | A cheap default tier with a `cheapest`/`cheapest_input` strategy plus a reasoning tier reached by rules |
| "Never silently spend more" | Explicit `tierPolicies[tier].fallbackTiers`; an empty list is terminal |
| Several eligible models in one role | Ordered pool plus `first`, `cheapest`, `largest_context`, or `random` |
| Long sessions, model continuity | Consider `affinity.mode` and explain its limits; do not promise cache reuse |
| Preserve a premium allowance for demanding work | `economics.dimout` for named tiers with explicit alternatives; use real user-supplied allowance facts and preserve the existing economics mode |
| Subscription-first with metered fallbacks | `economics.preference.billingClass` with declared observations, and say that it is a preference, not a cap |
| Mixed requests that need judgment | Keep the classifier enabled and give every custom tier explicit `classifier.criteria` |

For Dimout setup or allowance updates, follow the Economics reference. Preserve the existing economics mode unless the user explicitly approves a change. Switching Economics to observe stops existing reserve enforcement. To observe only Dimout under active Economics policy, set `economics.dimout.mode: "observe"`. Omit it to inherit. Do not set child policy or flip the parent for a Dimout-only request. For qualified automatic Codex acquisition, configure the provider scope without requiring a manual reading. For manual fallback, ask only for missing confirmed facts. The tool cannot read retained accepted period or revision state. When a reading must supersede accepted facts, ask for the current period identity, sequence and revision if unknown. Follow the reference; do not guess. Check and preview before requesting approval. Report the reading as active only after `/bifrost inspect` confirms acceptance.

Leave out anything the goal does not need. Do not disable an existing
classifier only because the goal mentions fixed roles. Disable it only when the
user requests rule-only routing or the stated goal requires a fully deterministic
rule set and every relevant prompt has an explicit route. If the classifier
stays enabled, provide criteria for each custom tier. Do not add economics,
affinity, or reliability fields as decoration.

## Reporting

Aim for five to ten lines:

```text
Tiers: orchestrator -> provider/strong (first)
       implement -> provider/cheap (cheapest), fallback: review
       review -> provider/reviewer (first), no fallback
Classifier: unchanged (existing setting retained)
Tradeoff: review prompts that do not match a rule use the default tier.
Not covered: Bifrost cannot cap spending; the metered preference is advisory.
Apply to .pi/bifrost.json? (adds models, default, rules, schemaVersion)
```

After a successful apply, state that the configuration is saved and active, or
that `/bifrost reload` is required, and name the tier prefixes or rules the user
can use per turn. Offer to open the saved file only when the host exposes a
real open-file API; do not use a scratch editor, shell command, or inferred
capability as a substitute. Current Pi extension UI exposes text editing but
no API for opening a config path, so report the saved path instead of claiming
it was opened.

## Do not

- Do not edit configuration files by hand or with shell tools; use the tool so
  validation, layering, and writes stay safe.
- Do not run `/bifrost init`, model probing, or a registry refresh on your own
  initiative to satisfy a goal: those operations can send provider requests and
  spend credits. Work with the inventory `inspect` reports, including its
  provider sign-in state. The one exception is the tool's own live probe, which
  stays opt-in: ask first, say that it runs one primary probe per model, and pass
  `"probe":true` only after the user agrees.
- Do not retry `apply` after a `stale` result with the same digests. Re-inspect,
  re-check, and re-confirm with the user. A project with no configuration yet
  can receive Bifrost's automatic first-use starter pools while you work, so a
  proposal made before that save goes stale — re-run check and confirm again.
- Do not claim Bifrost controls a model that another orchestration extension
  pins explicitly.
