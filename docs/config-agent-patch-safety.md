# Config-agent patch safety

`bifrost_config` writes a user's configuration, so its patch path, rejection
rules, and report are contracts rather than implementation details. This page
records why each rule has its current shape. Change a rule only with the reason
below in hand.

## Composition

- **Plain objects merge; everything else replaces.** A patch names the field it
  wants to change, so a partial edit must keep unspecified siblings at any depth
  (#237). Arrays, scalars, and `null` replace the whole value during composition; the composed source must still pass validation.
- **`null` is a value, not a delete marker.** Deleting a key is expressed by
  top-level `remove` or a full `candidate`. Removal runs before patch merge, so a key both removed and patched starts from nothing. A deep merge cannot tell an omitted
  key from a key the user did not mention, so omission preserves.
- **Neither argument is mutated.** Merged objects are new; untouched subtrees are
  shared because nothing downstream writes into them.

## Rejection

- **The patch unsafe-key scan rejects `__proto__`.** Other validation still applies. It is the one key that rewrites an object's
  prototype when written by index, and a host JSON patch can carry it even though
  the schema never declares it. `constructor` and `prototype` are ordinary
  own-property writes, and tier, criteria, and scope maps may legitimately use
  those names — rejecting them would break valid configuration.
- **The walk covers arrays and every nested value.** A container that the merge
  replaces wholesale must not be able to hide the key. The scan runs before the
  merge, so a rejected patch changes nothing.
- **Depth is bounded before recursion.** A very deep patch must fail as input,
  not as a stack overflow.

## Write eligibility and authorization

- An explicit user request to change configuration authorizes the agent to apply that scoped change; inspect, explain and recommend requests do not. This is workflow guidance, not runtime proof of user intent. Resolve unclear intent, layer or material consequences before writing.
- A check is not authorization to write. Apply must match the checked proposal and source, effective configuration, catalog and applicable classifier-runtime digests (or the corresponding checked proposal handle). The proposal digest binds the serialized source and prospective effective configuration. Old outstanding handles and source-only digests are stale after this change; run check again. Apply requires no Bifrost-specific confirmation and works in TUI, RPC and headless hosts.
- Revalidate guarded inputs and recompose the effective configuration before writing. Check cancellation immediately before the synchronous atomic replacement, the commit point. After that point report saved state honestly, including validation or reload failure. Atomic replacement is not compare-and-swap; an external edit between the final check and rename may be overwritten.
- Live probes require separate informed consent, including resource and privacy consequences. Authentication inspection may refresh OAuth tokens.

## Passive path inspection

- **`inspect-path` is read-only and passive.** It reads loaded configuration layers and, when the host supplies one, the loaded runtime configuration snapshot. It performs no write, reload, provider sign-in refresh, model probe, catalog lookup, or classifier call. Path parsing and schema support checks run before source layers are read, so malformed or unsupported paths have no configuration read side effects.
- **It reports only supported schema paths.** Dotted paths and RFC 6901 JSON Pointers identify one effective path. Unknown schema paths are rejected as `unknown_path`; malformed input is a usage error. A supported path reports `unset` only when no effective value remains after defaults and layer composition (an absent saved value can still resolve to `default`). No value is synthesized.
- **Provenance follows the loader and merge rules.** Reports distinguish runtime defaults, explicit layer values, mixed origins, and overridden lower values, including classifier criteria merges, routing-scope intersection, and loader-generated default rules. Defaults come from runtime seed defaults, not schema annotations, and classic shallow-merged objects name the layer that supplied each effective field.
- **Runtime state is not inferred.** The optional `loadedConfig` dependency supplies the host's active loaded configuration. When it is absent, runtime availability is reported as unavailable with a reason; inspected saved state is never presented as loaded state.
- **Secrets and prompt content are redacted by default.** Credential-like keys and classifier `systemPrompt` and `criteria` paths report `[redacted]`. The same redaction applies to the `inspect` operation's `effectiveConfig`, to overridden values, and to runtime values. Path length and segment count, value previews, overridden entries, issues, notes, and report text are bounded with visible omission metadata where applicable.

## Reported paths

- **The path value uses only JSON Pointer escapes** (`~0` for `~`, `~1` for `/`).
  Control characters stay in the value. Encoding them into the path would map a
  real newline and a literal `\u000a` key onto the same text, so two changes would
  be reported as one.
- **Escaping for display is a presentation concern.** Display sites escape
  backslashes and control characters, which keeps each change on one line without
  touching path identity.
- **Arrays stay one entry at their own path.** Element-by-element entries would
  imply a merge that does not happen.
- **`nestedChanges` is additive.** The top-level `changes` list keeps its field
  contract for existing consumers.

## Report budget

- **The report builder has a 120-line budget, marker included.** The marker counts
  as one of those logical lines; it is not an extra entry.
- **The tail is protected.** Write eligibility and the apply digests are what the
  agent copies out of the report, so truncation may shorten only the optional
  detail above them.
- **Tail detail has its own caps** (`MAX_CHANGE_LINES`, `MAX_WARNING_LINES`,
  `MAX_PROBE_FAILURE_LINES`). Without them a candidate that warns on every model
  grows the tail without limit, which is how the marker/budget bug appeared.
- **Every truncation is visible.** Each capped list prints how many entries were
  omitted. Apply reports protect recovery and Economics notes ahead of a capped
  warning list. Use the complete structured result (`details.nestedChanges`,
  `details.issues`, `details.liveProbe`, `details.notes`) rather than the truncated display. Do not add a detail list that can grow unbounded.
