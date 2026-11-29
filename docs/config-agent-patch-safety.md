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

## Write eligibility and approval

- A check is not authorization to write. Apply must match the checked proposal and source, effective configuration, catalog and applicable classifier-runtime digests (or the corresponding checked proposal handle).
- The complete exact proposal must fit the approval bound before opening the Pi TUI dialog. The user must explicitly Apply after the rendered sequential summary or exact-detail pages. Summary approval does not establish inspection of every value. Preserve resize invalidation and cancellation; RPC and headless apply are refused.
- Revalidate guarded inputs and recompose the approved effective configuration after approval and before the write. Reject stale proposals. Distinguish a failed write from a completed write whose subsequent validation or reload fails; do not report an invalid configuration as activated.

## Reported paths

- **The path value uses only JSON Pointer escapes** (`~0` for `~`, `~1` for `/`).
  Control characters stay in the value. Encoding them into the path would map a
  real newline and a literal `\u000a` key onto the same text, so two changes would
  be reported as one.
- **Escaping for display is a presentation concern.** Display sites escape
  backslashes and control characters, which keeps each change on one line without
  touching path identity. The approval dialog renders the path through JSON, so
  the same path shows a different (also unambiguous) spelling there.
- **Arrays stay one entry at their own path.** Element-by-element entries would
  imply a merge that does not happen.
- **`nestedChanges` is additive.** The top-level `changes` list keeps its field
  contract because approval summaries and rule/pool summaries read it.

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
  omitted. Use the complete structured result (`details.nestedChanges`,
  `details.issues`, `details.liveProbe`) rather than the truncated display. Do not add a detail list that can grow unbounded.
