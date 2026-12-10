#!/usr/bin/env node
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { gateDirectory, git, gitTruth, installedToolVersions, matchNamedTestEvent, parseArgs, processGroupExists, sourceFingerprint, summarizeCases, terminateProcessGroup, verificationGateEnvironment } from "./acceptance/core.mjs";
import { exportCiReportIfConfigured } from "./ci-report.mjs";
import { digestOf, MAX_CASE_BYTES, MAX_CASE_FILES } from "./verification-plan.mjs";
import { REQUIRED_GATES, sourceHash, workingTreeClean } from "./verify-release.mjs";
export { processGroupExists, terminateProcessGroup, verificationGateEnvironment };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_FILES = {
  contract: "./acceptance/profiles/contract.mjs",
  live: "./acceptance/profiles/live.mjs",
};
const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_REPORTER_LINE_BYTES = 1024 * 1024;
const MAX_REPORTER_EVENTS = 20_000;
const MAX_REPORTER_EVENT_BYTES = 16 * 1024 * 1024;
export const NODE_TEST_GATES = new Map([
  ["test", { paths: ["tests/*.test.ts", "tests/*.test.mjs", "modules/*/tests/*.test.ts", "modules/*/tests/*.test.mjs"] }],
  ["test:integration", { paths: ["tests/integration/**/*.test.mjs"] }],
]);

/** Exact argv for a structured-reporting unit gate; shared with its test so the
 *  suite exercises the executor's real selection rather than a copy of it. */
export function nodeTestArgs({ gate, reporterPath }) {
  return [
    "--test",
    "--experimental-strip-types",
    `--test-reporter=${reporterPath}`,
    ...(gate.pattern ? [`--test-name-pattern=${gate.pattern}`] : []),
    ...gate.paths,
  ];
}
let receivedSignal;
// Per-child termination state so concurrent gates can each be signalled and
// awaited independently. The single-child path is unchanged.
const childStates = new Map();
const SUPPORTING_TESTS = [
  { id: "support:push-revision", requirement: "R16", file: "tests/acceptance-runner.test.mjs", name: "actual acceptance CLI binds proposed-merge identity through manifest and upload", boundary: "actual acceptance CLI binds multi-commit push after SHA and proposed-merge event/base/head/run/attempt through exact manifest upload" },
  { id: "support:controller:final-authorization", requirement: "R16", file: "tests/merge-controller.test.mjs", name: "source fault controls exercise server protection, final authorization, and saved intent", boundary: "actual fake-gh CLI; private source faults hit each named assertion and exact restoration passes" },
  {"id": "support:g07:campaign", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "matches the independent model with the campaign default seed", "boundary": "single-scope/no-observation independent model; campaign FC_SEED varies this sample, pinned replays retained"},
  {"id": "support:g02:01", "requirement": "R06", "file": "tests/integration/activation-cancellation-acceptance.test.mjs", "name": "handles false and throwing physical activation without late dispatch", "boundary": "registered handler with fake pi/ctx; physical activation failure and cancellation"},
  {"id": "support:g02:02", "requirement": "R06", "file": "tests/integration/activation-cancellation-acceptance.test.mjs", "name": "stops an aborted registry wait and preserves a newer editor draft", "boundary": "registered handler with fake pi/ctx; physical activation failure and cancellation"},
  {"id": "support:g02:03", "requirement": "R06", "file": "tests/integration/activation-cancellation-acceptance.test.mjs", "name": "does not dispatch after a late classifier result", "boundary": "registered handler with fake pi/ctx; physical activation failure and cancellation"},
  {"id": "support:g02:04", "requirement": "R06", "file": "tests/integration/activation-cancellation-acceptance.test.mjs", "name": "lets a manual pin win over an in-flight registry refresh", "boundary": "registered handler with fake pi/ctx; physical activation failure and cancellation"},
  {"id": "support:g02:05", "requirement": "R06", "file": "tests/integration/activation-cancellation-acceptance.test.mjs", "name": "fault control: removing the late-abort guard allows forbidden late dispatch", "boundary": "registered handler with fake pi/ctx; physical activation failure and cancellation"},
  {"id": "support:g02-native:01", "requirement": "R06", "file": "tests/integration/native-activation-cancel.test.mjs", "name": "cancels real AgentSession activation behind a proven deny-all fence", "boundary": "real pinned AgentSession streaming-steer cancellation and manual override; mutant proves selected-model flip, not provider dispatch"},
  {"id": "support:g04:01", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "exact cache hit avoids the classifier and decoy models", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:02", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "fuzzy cache hit avoids the classifier and an unrelated prompt still misses", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:03", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "restart preserves the cache hit with empty network violations", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:04", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "TTL expiry invalidates the entry using a persisted out-of-window timestamp", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:05", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "a cache hit with no eligible candidate recomputes selection instead of dispatching the cached model", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:06", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "cache disabled skips lookup and write without deleting prior entries", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:07", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "persists normalized prompt words and no response content", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:08", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "a changed classifier criterion (semantic key) invalidates the cached decision", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g04:09", "requirement": "R12", "file": "tests/integration/cache-lifecycle-acceptance.test.mjs", "name": "fault control: removing the semantic-key guard turns the named invalidation assertion RED", "boundary": "real Pi with local fake providers; cache requests, persistence and semantic-key fault"},
  {"id": "support:g03-lifecycle:01", "requirement": "R16", "file": "tests/integration/replay-fault-lifecycle.test.mjs", "name": "accepts exactly one GREEN pass and rejects a reporter pass count of 10", "boundary": "owned test-process lifecycle controls; not product generation"},
  {"id": "support:g03-lifecycle:02", "requirement": "R16", "file": "tests/integration/replay-fault-lifecycle.test.mjs", "name": "terminates a hung owned run, verifies group absence, and refuses a timeout as RED evidence", "boundary": "owned test-process lifecycle controls; not product generation"},
  {"id": "support:g03-lifecycle:03", "requirement": "R16", "file": "tests/integration/replay-fault-lifecycle.test.mjs", "name": "retains the proof scratch and preserves the pending failure when owned-group signals are denied", "boundary": "owned test-process lifecycle controls; not product generation"},
  {"id": "support:g03-lifecycle:04", "requirement": "R16", "file": "tests/integration/replay-fault-lifecycle.test.mjs", "name": "retains scratch when an injected runner throws after spawning, then reclaims after verified death", "boundary": "owned test-process lifecycle controls; not product generation"},
  {"id": "support:g03-lifecycle:05", "requirement": "R16", "file": "tests/integration/replay-fault-lifecycle.test.mjs", "name": "preserves a real assertion failure and reclaims scratch once the owned group is verified dead", "boundary": "owned test-process lifecycle controls; not product generation"},
  {"id": "support:g07:01", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "matches the independent model across generated operation sequences", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:02", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "matches the independent model across a wider generated sample", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:03", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "releases an expired receipt lease when pruning during unrelated admission", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:04", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "keeps durable history after an invalid owner operation", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:05", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "shrinks and replays a faulty model control to a minimal sequence", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:06", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "predicts exact half-open lease expiry boundaries", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:07", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "continues meaningful operations after a real v2 store restart", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:08", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "accepts the unmodified production transitions", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:09", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "rejects the settleFailureSkipsGenerationBump control", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:10", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "rejects the leaseMaximumLifetimeIgnored control", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:11", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "rejects the settledOutcomeDedupLedgerDropped control", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:12", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "rejects the revisionSkipsTwo control", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g07:13", "requirement": "R08", "file": "tests/reliability-v2-state-machine.test.ts", "name": "rejects the unexpectedAdmissionReason control", "boundary": "independent single-scope/no-observation transition model and in-process durable store restart"},
  {"id": "support:g03:guard-1", "requirement": "R06", "file": "tests/integration/auto-virtual.test.mjs", "name": "records the candidate source hash and proves isSideEffectFreeAllowanceFailure faults the output-effect no-replay assertion", "boundary": "real Pi guard fault proof; first permissive unsafe-replay bypass, remaining restrictive safe-path sensitivity"},
  {"id": "support:g03:guard-2", "requirement": "R06", "file": "tests/integration/auto-virtual.test.mjs", "name": "proves autoBoundaryStillActive faults the synthetic tool side-effect no-replay assertion", "boundary": "real Pi guard fault proof; first permissive unsafe-replay bypass, remaining restrictive safe-path sensitivity"},
  {"id": "support:g03:guard-3", "requirement": "R06", "file": "tests/integration/reliability-v2-auto.test.mjs", "name": "proves allowanceRetryBoundaryStillSafe faults the v2 Auto allowance-retry assertion", "boundary": "real Pi guard fault proof; first permissive unsafe-replay bypass, remaining restrictive safe-path sensitivity"},
  {"id": "support:g01:01", "requirement": "R16", "file": "tests/integration/native-faux-lifecycle.test.mjs", "name": "routes real AgentSession turns by direct rules, tier override precedence, and default", "boundary": "shared bounded native faux harness; owned detached group receipts; deny-all probe; credential canaries absent"},
  {"id": "support:g01:02", "requirement": "R16", "file": "tests/integration/native-lifecycle-cleanup.test.mjs", "name": "bounds the submitted lifecycle parent with denied cleanup and ignore descendant pipes", "boundary": "shared bounded native faux harness; owned detached group receipts; deny-all probe; credential canaries absent"},
  {"id": "support:g01:03", "requirement": "R16", "file": "tests/integration/native-lifecycle-cleanup.test.mjs", "name": "bounds the submitted lifecycle parent with denied cleanup and inherit descendant pipes", "boundary": "shared bounded native faux harness; owned detached group receipts; deny-all probe; credential canaries absent"},
  {"id": "support:g05:01", "requirement": "R06", "file": "tests/integration/classifier-transport-acceptance.test.mjs", "name": "counts one registry classifier attempt and one final generation on success", "boundary": "registered transports (registry/endpoint/subprocess) with injected seam; one total budget; abort boundaries"},
  {"id": "support:g05:02", "requirement": "R06", "file": "tests/integration/classifier-transport-acceptance.test.mjs", "name": "does not start the paid subprocess fallback after abort while the registry transport is pending", "boundary": "registered transports (registry/endpoint/subprocess) with injected seam; one total budget; abort boundaries"},
  {"id": "support:g05:03", "requirement": "R06", "file": "tests/integration/classifier-transport-acceptance.test.mjs", "name": "does not retry a TypeSafe auth failure or a native auth failure", "boundary": "registered transports (registry/endpoint/subprocess) with injected seam; one total budget; abort boundaries"},
  {"id": "support:g05:04", "requirement": "R06", "file": "tests/integration/classifier-transport-acceptance.test.mjs", "name": "keeps the TypeSafe official endpoint pin and uses the injected transport at that boundary", "boundary": "registered transports (registry/endpoint/subprocess) with injected seam; one total budget; abort boundaries"},
  {"id": "support:g05:05", "requirement": "R06", "file": "tests/integration/classifier-transport-acceptance.test.mjs", "name": "records the unsupported composition: an endpoint classifier never uses the subprocess transport", "boundary": "registered transports (registry/endpoint/subprocess) with injected seam; one total budget; abort boundaries"},
  {"id": "support:g05:06", "requirement": "R06", "file": "tests/integration/classifier-transport-acceptance.test.mjs", "name": "fault control: removing the aborted-session guard starts a forbidden fallback prompt", "boundary": "registered transports with injected seam; isolated source-copy mutation; named AssertionError RED then restored hash-verified"},
  {"id": "support:r10:reserve-positive", "requirement": "R10", "file": "tests/integration/economic-policy-acceptance.test.mjs", "name": "dispatches the reserve-positive candidate and records the exact allowed-model set", "boundary": "configured explicit reserve policy; synthetic economic signals and fake-provider dispatch"},
  {"id": "support:r10:reserve-equality", "requirement": "R10", "file": "tests/integration/economic-policy-acceptance.test.mjs", "name": "rejects a candidate whose remaining ratio equals the reserve ratio", "boundary": "configured explicit reserve policy; equality boundary with synthetic signal"},
  {"id": "support:g06:03", "requirement": "R11", "file": "tests/integration/affinity-policy-acceptance.test.mjs", "name": "retains an eligible same-tier anchor over the strategy winner", "boundary": "pure resolver + registered handler; independent oracles; observe/retain/off composed"},
  {"id": "support:g06:04", "requirement": "R11", "file": "tests/integration/affinity-policy-acceptance.test.mjs", "name": "hard-excludes an anchor that leaves the eligible pool", "boundary": "pure resolver + registered handler; independent oracles; observe/retain/off composed"},
  {"id": "support:r10:reserve-mutation", "requirement": "R10", "file": "tests/integration/economic-policy-acceptance.test.mjs", "name": "fails the named reserve-equality assertion under a hard-filter-bypass fault in an isolated copy", "boundary": "synthetic economic signal; isolated source-copy mutation; named AssertionError RED then restored hash-verified"},
  {"id": "support:g06:06", "requirement": "R11", "file": "tests/integration/affinity-policy-acceptance.test.mjs", "name": "fails the named hard-exclusion assertion under a hard-filter-bypass fault in an isolated copy", "boundary": "pure resolver with independent oracles; isolated source-copy mutation; named AssertionError RED then restored hash-verified"},
  {"id": "support:g08:01", "requirement": "R08", "file": "tests/integration/provider-control-acceptance.test.mjs", "name": "applies a persisted Retry-After pause in real Pi, blocks the provider until expiry, then recovers a healthy same-provider model", "boundary": "real pinned Pi pause/recovery journeys + migration fence; deterministic clocks below Pi"},
  {"id": "support:g08:02", "requirement": "R08", "file": "tests/integration/provider-control-acceptance.test.mjs", "name": "admits one recovery trial at the exact Retry-After expiry and refuses reset until it settles", "boundary": "real pinned Pi pause/recovery journeys + migration fence; deterministic clocks below Pi"},
  {"id": "support:g08:03", "requirement": "R08", "file": "tests/integration/reliability-migration-acceptance.test.mjs", "name": "migrates a nonempty v1 source to an exact backup and restarts into v2 state", "boundary": "real pinned Pi pause/recovery journeys + migration fence; deterministic clocks below Pi"},
  {"id": "support:g08:04", "requirement": "R08", "file": "tests/integration/reliability-migration-acceptance.test.mjs", "name": "rejects a held active v1 source writer before backup or v2 mutation at the deterministic fence boundary", "boundary": "real pinned Pi pause/recovery journeys + migration fence; deterministic clocks below Pi"},
  {"id": "support:g08:05", "requirement": "R08", "file": "tests/integration/reliability-migration-acceptance.test.mjs", "name": "RED-proves the migration mutation-before-validation guard in an isolated source copy", "boundary": "real Pi journeys with task-local fault runner; isolated source-copy mutation; named AssertionError RED then restored hash-verified"},
  {"id": "support:g08:06", "requirement": "R08", "file": "tests/integration/provider-control-acceptance.test.mjs", "name": "RED-proves the provider pause/expiry guard in an isolated source copy", "boundary": "real Pi journeys with task-local fault runner; isolated source-copy mutation; named AssertionError RED then restored hash-verified"},
  {"id": "support:g09:01", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "keeps the debug trace inside an explicit key allowlist and free of canaries", "boundary": "real Pi debug artifact; top-level row allowlist plus recursive exact RouteDecisionSummary schema and nested canary check"},
  {"id": "support:g09:02", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "keeps classifier toggles session-only and resumes configured classification after restart", "boundary": "real Pi RPC + fake providers; per-turn attempt deltas prove session suppression, restart behavior, and no saved classifier state"},
  {"id": "support:g09:03", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "gates the pi-native detailed trace on global debug and the typesafe trace on both gates", "boundary": "actual pi-native/TypeSafe trace gate rows; missing-model/credential boundary, not completed classification"},
  {"id": "support:g09:04", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "fault control: leaking the prompt projection turns the named redaction assertion RED", "boundary": "command/artifact privacy; isolated source-copy mutation; named AssertionError RED then restored hash-verified"},
  {"id": "support:g10:01", "requirement": "R16", "file": "tests/integration/decision-parity-acceptance.test.mjs", "name": "aligns active economic reserve decisions across all three surfaces", "boundary": "installed packed API + runtime + preview parity; hand-written scenario source; no circular oracle"},
  {"id": "support:g10:02", "requirement": "R16", "file": "tests/integration/decision-parity-acceptance.test.mjs", "name": "returns a cancelled envelope with no classifier call before or after cancellation on the installed API", "boundary": "installed packed API + runtime + preview parity; hand-written scenario source; no circular oracle"},
  {"id": "support:g10:03", "requirement": "R16", "file": "tests/router-package.test.mjs", "name": "installs the packed JS API and resolves without loader flags on Node 22.19+", "boundary": "installed packed API + runtime + preview parity; hand-written scenario source; no circular oracle"},
  {"id": "support:g11:01", "requirement": "R16", "file": "tests/integration/command-policy-acceptance.test.mjs", "name": "dispatches to the fresh declared billing-class preference and makes no classifier call", "boundary": "shared HTTP/Pi RPC fixture: mechanics-only consolidation; titles byte-identical; guarded shutdown"},
  {"id": "support:g11:02", "requirement": "R16", "file": "tests/integration/legacy-behavior.test.mjs", "name": "keeps the last-good strict boundary after a null project reload and blocks active-model generation", "boundary": "shared HTTP/Pi RPC fixture: mechanics-only consolidation; titles byte-identical; guarded shutdown"},
  {"id": "runtime-preview-router-parity", "requirement": "R01", "file": "tests/integration/decision-parity-acceptance.test.mjs", "name": "keeps selected, excluded, fallback, and no-route decisions aligned across all three surfaces", "boundary": "pinned Pi physical runtime, pinned Pi offline preview, and installed packed resolve-only API", "caseArtifact": "cases/runtime-preview-router-parity/parity.json"},
  {"id": "support:r06:strict-activation", "requirement": "R06", "file": "tests/strict-runtime.test.ts", "name": "handles false and throwing physical activation inside a strict policy", "boundary": "registered runtime handler; not Pi RPC"},
  {"id": "support:r06:cancelled-registry-wait", "requirement": "R06", "file": "tests/strict-runtime.test.ts", "name": "stops an aborted registry wait and preserves a newer editor draft", "boundary": "registered runtime handler; not Pi RPC"},
  {"id": "support:r09:invalid-reload", "requirement": "R09", "file": "tests/strict-runtime.test.ts", "name": "blocks invalid policy at startup and retains last-good config on invalid reload", "boundary": "config/runtime unit boundary"},
  {"id": "support:r10:declared-billing-class", "requirement": "R10", "file": "tests/integration/command-policy-acceptance.test.mjs", "name": "dispatches to the fresh declared billing-class preference and makes no classifier call", "boundary": "real Pi RPC with synthetic registry; no live billing adapter"},
  {"id": "support:r10:observe-mode", "requirement": "R10", "file": "tests/integration/economic-policy-acceptance.test.mjs", "name": "reports would-reject in observe mode without excluding or blocking the candidate", "boundary": "explicit observe policy; decision evidence without admission effect"},
  {"id": "support:r10:multi-window", "requirement": "R10", "file": "tests/economic-signals.test.ts", "name": "requires all configured windows to pass and treats absolute values without a limit as unknown", "boundary": "pure typed signal evaluation; multiple independent windows and units"},
  {"id": "support:r10:window-expiry", "requirement": "R10", "file": "tests/economic-signals.test.ts", "name": "expires each window independently when another window in its signal resets", "boundary": "pure typed signal evaluation; per-window expiry and reset"},
  {"id": "support:r10:account-scope", "requirement": "R10", "file": "tests/economic-signals.test.ts", "name": "keeps account scope matching gated by explicit host capability and exact binding", "boundary": "opaque account scope requires explicit host capability and exact binding"},
  {"id": "support:r10:source-provenance", "requirement": "R10", "file": "tests/economic-signals.test.ts", "name": "validates explicit source authority and alias-keyed source ordering", "boundary": "source authority and alias provenance"},
  {"id": "support:r10:no-hidden-fetch", "requirement": "R10", "file": "tests/integration/economic-policy-acceptance.test.mjs", "name": "makes no hidden quota fetch or external socket while routing and previewing", "boundary": "explicit local observations only; no automatic quota adapter or network fetch"},
  {"id": "support:r03:settled-failure-once", "requirement": "R03", "file": "tests/integration/auto-virtual.test.mjs", "name": "opens the circuit on failure and visibly degrades to the last dispatched model", "boundary": "real Auto user turns prove one settled failure increments reliability once and a later clean settle adds no failure"},
  {"id": "support:r04:host-classifier-inventory", "requirement": "R04", "file": "tests/integration/native-classifier.test.mjs", "name": "routes real AgentSession through Pi-native classifier behind a proven deny-all fence", "boundary": "The pinned Pi host proves getAvailable excludes classifier-only entries while getAvailableOfType returns the registered classifier"},
  {"id": "support:r04:virtual-bootstrap-exclusion", "requirement": "R04", "file": "tests/auto-bootstrap-runtime.test.ts", "name": "excludes virtual and classifier-typed models from first-use probes and generated pools", "boundary": "registered Pi hooks prove only chat models are probed and saved during first-use setup"},
  {"id": "support:r04:discovery-kind-exclusion", "requirement": "R04", "file": "tests/discovery-properties.test.ts", "name": "matches independent ordered expansion, exact identities and kind exclusion", "boundary": "property-based resolver test excludes virtual and classifier kinds from generation candidates"},
  {"id": "support:r04:classifier-registry-separation", "requirement": "R04", "file": "tests/classifier-registry-helper.test.ts", "name": "separates chat models from classifier catalog and exposes auth and classify", "boundary": "fake Pi registry keeps classifier-only models on typed accessors"},
  {"id": "support:r04:init-chat-pools", "requirement": "R04", "file": "tests/bifrost-commands.test.ts", "name": "saves in-memory starter pools and their default atomically with a manual classifier choice", "boundary": "init starter pools contain generation models while classifier selection remains separate"},
  {"id": "support:r04:advisory-requirements", "requirement": "R04", "file": "tests/config.test.ts", "name": "allows advisory requirements and rejects unsupported enforcement or fields", "boundary": "general requirement mode remains advisory; modality enforcement is deferred"},
  {"id": "support:r11:eligible-affinity", "requirement": "R11", "file": "tests/routing.test.ts", "name": "retains an automatic anchor only inside the selected tier's final strategy pool", "boundary": "pure resolver; branch/session lifecycle not proven"},
  {"id": "support:r11:explicit-target-origin", "requirement": "R11", "file": "tests/routing.test.ts", "name": "does not restore an anchor excluded by preferred-class selection or explicit intent", "boundary": "pure resolver; direct/exact target origin is not promoted or overridden by affinity"},
  {"id": "support:r13:packed-experimental-api", "requirement": "R13", "file": "tests/router-package.test.mjs", "name": "installs the packed JS API and resolves without loader flags on Node 22.19+", "boundary": "installed experimental consumer API; stable versioned contract deferred"},
  {"id": "support:r14:redacted-observation", "requirement": "R14", "file": "tests/typesafe-classifier.test.ts", "name": "persists only redacted TypeSafe debug metadata", "boundary": "unit privacy projection; not complete local trace contract"},
  {"id": "support:r17:generic-strategy", "requirement": "R17", "file": "tests/routing.test.ts", "name": "defaults to first", "boundary": "pure generic strategy resolver; arbitrary tier strings separately configured"},
  {"id": "support:r17:arbitrary-tier-strategy", "requirement": "R17", "file": "tests/routing.test.ts", "name": "uses generic strategies for arbitrary custom tier keys across providers", "boundary": "pure resolver; custom tier key and provider-neutral cheapest strategy"},
  {"id": "support:r17:model-free-defaults", "requirement": "R17", "file": "tests/config.test.ts", "name": "keeps bundled starter pools empty and free of maintainer model IDs", "boundary": "bundled public bifrost.json template"},
  {"id": "support:r17:public-defaults", "requirement": "R17", "file": "tests/integration/init-regression.test.mjs", "name": "adds public starter defaults when reconciliation has no membership changes", "boundary": "pinned Pi init; generated default policy with no maintainer model IDs"},
  {"id": "support:g09:05", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "persists reliability artifacts without saving the session-only classifier choice", "boundary": "real Pi v1/provider reliability exact keys; classifier-off command creates no runtime state; v2 state has its own Auto witness below"},
  {"id": "support:g09:11", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "audits bounded redacted reliability v2 state from a real Pi Auto failure", "boundary": "real Pi Auto/v2 failed generation after explicit v2 initialization; persisted sidecar exact recursive keys, bounded values, and canaries"},
  {"id": "support:g09:12", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "fault control: a canary added to persisted v2 state turns the exact-schema assertion RED", "boundary": "isolated store-writer mutant on real Auto/v2 path; state canary fails named recursive schema assertion; pristine rerun stays GREEN"},
  {"id": "support:g09:13", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "fault controls: nested unknown fields and prompt canaries fail decision schema audit", "boundary": "two isolated debug-projection mutants fail nested exact-key and canary assertions; pristine Pi reruns stay GREEN"},
  {"id": "support:g09:06", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "fault control: an undeclared pi-native trace key turns the per-backend allowlist assertion RED", "boundary": "actual emitted pi-native trace row contract with isolated source-copy fault; not completed native classification"},
  {"id": "support:g09:07", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "cleanup control: an uncertain reported receipt retains the private source copy and preserves the real cleanup error", "boundary": "real owned Pi run safely closed before uncertain reported receipt injection; exact path retention and error identity"},
  {"id": "support:g09:08", "requirement": "R14", "file": "tests/integration/command-privacy-acceptance.test.mjs", "name": "cleanup control: a missing actual receipt retains every owned path and preserves the real cleanup error", "boundary": "real owned Pi run safely closed before losing the reported receipt; post-teardown retained paths and error identity"},
  {"id": "support:g09:09", "requirement": "R14", "file": "tests/acceptance-runner.test.mjs", "name": "projects real Node test events into a declared allowlist without leaking off-channel diagnostics", "boundary": "actual Node reporter/writer projection; intentional source and bounded diagnostic fields are outside content exclusion"},
  {"id": "support:g09:10", "requirement": "R14", "file": "tests/acceptance-runner.test.mjs", "name": "fault control: an undeclared acceptance projection key turns the named allowlist assertion RED", "boundary": "generated acceptance projection with an isolated undeclared-key fault; not global artifact redaction"},
];

function usage() {
  return [
    "Usage: npm run acceptance -- [--profile deterministic|contract|live]",
    "Distributed qualification: --verification screenshots/verification/<run>/result.json",
    "Live only: --allow-live --allow-model provider/model (exactly one model)",
    "           [--max-requests-per-model 1..4] [--deadline-seconds 1..300]",
  ].join("\n");
}

export function sanitize(text) {
  return text
    .replace(/((?:proxy-)?authorization|cookie|set-cookie|x-api-key)\s*[:=]\s*[^\r\n]+/gim, "$1: [REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]");
}

export function sanitizeJsonEvent(value, key = "") {
  if (typeof value === "string") return key === "file" || key === "name" ? value : sanitize(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonEvent(item, key));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, sanitizeJsonEvent(childValue, childKey)]));
}

function signalExitCode(signal) {
  return signal === "SIGINT" ? 130 : 143;
}

function signalProcessGroup(child) {
  if (!child?.pid) return;
  const state = childStates.get(child);
  if (state) state.termination ??= terminateProcessGroup(child);
}

export function registerTerminationHandlers() {
  const onSignal = (signal) => {
    receivedSignal ??= signal;
    for (const child of childStates.keys()) signalProcessGroup(child);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    return receivedSignal;
  };
}

function enforceGateNetworkBoundary(result, violationPath) {
  let violations = "";
  try { violations = readFileSync(violationPath, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (violations.length) {
    result.status = 1;
    result.stderr += "\nOutbound network guard recorded a blocked request; the deterministic gate failed.";
  }
  result.networkGuardArtifact = violationPath;
  return result;
}

function createOutputCapture(limit = MAX_CAPTURE_BYTES) {
  const segmentLimit = Math.floor(limit / 2);
  let size = 0;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  return {
    append(chunk) {
      let bytes = Buffer.from(chunk);
      size += bytes.length;
      if (head.length < segmentLimit) {
        const count = Math.min(segmentLimit - head.length, bytes.length);
        head = Buffer.concat([head, bytes.subarray(0, count)]);
        bytes = bytes.subarray(count);
      }
      if (bytes.length) tail = Buffer.concat([tail, bytes]).subarray(-segmentLimit);
    },
    text() {
      const truncated = size > limit;
      if (!truncated) return Buffer.concat([head, tail]).toString("utf8");
      return `${head.toString("utf8")}\n[stream output truncated]\n${tail.toString("utf8")}`;
    },
    truncated() { return size > limit; },
  };
}

export function runChild(command, args, {
  cwd,
  env,
  timeoutMs = 20 * 60 * 1000,
  captureLimit = MAX_CAPTURE_BYTES,
  onStdoutLine,
  reporterMaxEvents = MAX_REPORTER_EVENTS,
  reporterMaxBytes = MAX_REPORTER_EVENT_BYTES,
}) {
  return new Promise((resolveResult) => {
    if (receivedSignal) {
      resolveResult({ status: signalExitCode(receivedSignal), stdout: "", stderr: `Gate skipped after ${receivedSignal}.`, outputTruncated: false, reporterLineTooLarge: false });
      return;
    }
    const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const state = { termination: undefined };
    childStates.set(child, state);
    const stdout = createOutputCapture(captureLimit);
    const stderr = createOutputCapture(captureLimit);
    const decoder = new StringDecoder("utf8");
    let reporterRemainder = "";
    let reporterLineTooLarge = false;
    let reporterEventOverflowed = false;
    let reporterEventCount = 0;
    let reporterEventBytes = 0;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child);
    }, timeoutMs);
    const consumeStdoutText = (text) => {
      if (!onStdoutLine || reporterLineTooLarge) return;
      reporterRemainder += text;
      if (Buffer.byteLength(reporterRemainder) > MAX_REPORTER_LINE_BYTES && !reporterRemainder.includes("\n")) {
        reporterLineTooLarge = true;
        reporterRemainder = "";
        return;
      }
      const lines = reporterRemainder.split("\n");
      reporterRemainder = lines.pop() ?? "";
      for (const line of lines) {
        if (Buffer.byteLength(line) > MAX_REPORTER_LINE_BYTES) {
          reporterLineTooLarge = true;
          reporterRemainder = "";
          return;
        }
        const eventBytes = Buffer.byteLength(line);
        if (reporterEventCount >= reporterMaxEvents || reporterEventBytes + eventBytes > reporterMaxBytes) {
          reporterEventOverflowed = true;
          continue;
        }
        reporterEventCount++;
        reporterEventBytes += eventBytes;
        onStdoutLine(line.replace(/\r$/u, ""));
      }
    };
    child.stdout.on("data", (chunk) => {
      stdout.append(chunk);
      consumeStdoutText(decoder.write(chunk));
    });
    child.stderr.on("data", (chunk) => stderr.append(chunk));
    child.on("error", async (error) => {
      clearTimeout(timeout);
      let cleanupFailed = false;
      try { cleanupFailed = state.termination !== undefined && !(await state.termination); }
      catch { cleanupFailed = true; }
      childStates.delete(child);
      resolveResult({
        status: 1,
        stdout: stdout.text(),
        stderr: stderr.text() + error.message + (cleanupFailed ? "\nCould not confirm that the child process group terminated." : ""),
        outputTruncated: stdout.truncated() || stderr.truncated(),
        reporterLineTooLarge,
        reporterEventOverflowed,
      });
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timeout);
      if (!state.termination && process.platform !== "win32" && processGroupExists(child.pid)) {
        state.termination = terminateProcessGroup(child);
      }
      let cleanupFailed = false;
      try { cleanupFailed = state.termination !== undefined && !(await state.termination); }
      catch { cleanupFailed = true; }
      childStates.delete(child);
      consumeStdoutText(decoder.end());
      if (reporterRemainder && Buffer.byteLength(reporterRemainder) > MAX_REPORTER_LINE_BYTES) reporterLineTooLarge = true;
      if (onStdoutLine && !reporterLineTooLarge && reporterRemainder) onStdoutLine(reporterRemainder.replace(/\r$/u, ""));
      resolveResult({
        status: cleanupFailed ? 1 : timedOut ? 124 : receivedSignal ? signalExitCode(receivedSignal) : reporterLineTooLarge || reporterEventOverflowed ? 1 : code ?? 1,
        stdout: stdout.text(),
        stderr: (timedOut ? stderr.text() + `\nCommand timed out after ${timeoutMs} ms.` : signal ? stderr.text() + `\nProcess ended by ${signal}.` : stderr.text())
          + (cleanupFailed ? "\nCould not confirm that the child process group terminated." : ""),
        outputTruncated: stdout.truncated() || stderr.truncated(),
        reporterLineTooLarge,
        reporterEventOverflowed,
        processCleanupFailed: cleanupFailed,
      });
    });
  });
}

export async function executeVerificationGate({ root, script, testEvents, artifactDir, files }) {
  const gateEnvironment = verificationGateEnvironment({ root, artifactDir, script });
  const testGate = NODE_TEST_GATES.get(script);
  if (!testGate) {
    return enforceGateNetworkBoundary(await runChild("npm", ["run", script], { cwd: root, env: gateEnvironment.env }), gateEnvironment.violationPath);
  }
  const reporterPath = join(root, "scripts", "acceptance", "test-event-reporter.mjs");
  let malformedEvent = false;
  // A distributed partition runs the same reporter over its exact file inventory.
  const selectedGate = Array.isArray(files) ? { ...testGate, paths: files } : testGate;
  const result = await runChild(process.execPath, nodeTestArgs({ gate: selectedGate, reporterPath }), {
    cwd: root,
    env: gateEnvironment.env,
    onStdoutLine(line) {
      if (!line) return;
      try { testEvents.push(JSON.parse(line)); }
      catch { malformedEvent = true; }
    },
  });
  if (malformedEvent || result.reporterLineTooLarge) {
    result.status = 1;
    result.stderr += malformedEvent
      ? "\nNode test reporter returned malformed JSONL."
      : "\nNode test reporter emitted a line larger than the 1 MiB safety limit; structured event capture is incomplete.";
  }
  if (result.reporterEventOverflowed) {
    result.status = 1;
    result.stderr += "\nNode test reporter exceeded the structured event count or total-byte limit; structured event capture is incomplete.";
  }
  return enforceGateNetworkBoundary(result, gateEnvironment.violationPath);
}

function proposedMergeIdentity(options, env = process.env) {
  if (!options.proposedMerge) return undefined;
  return {
    eventName: env.GITHUB_EVENT_NAME,
    eventSha: env.BIFROST_PROPOSED_MERGE_SHA,
    baseSha: env.BIFROST_PROPOSED_BASE_SHA,
    headSha: env.BIFROST_PROPOSED_HEAD_SHA,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
  };
}

function manifestPathFor(root, manifestPath) {
  if (typeof manifestPath !== "string" || !manifestPath || /[\r\n]/u.test(manifestPath)) return null;
  const filePath = resolve(root, manifestPath);
  const relativePath = relative(root, filePath);
  if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${sep}`)
    || !relativePath.startsWith(`${join("screenshots", "verification")}${sep}`)
    || basename(relativePath) !== "result.json") return null;
  try {
    const realRoot = realpathSync(root);
    const realFile = realpathSync(filePath);
    const realRelative = relative(realRoot, realFile);
    if (isAbsolute(realRelative) || realRelative === ".." || realRelative.startsWith(`..${sep}`)) return null;
    return { filePath: realFile, relativePath };
  } catch {
    return { filePath, relativePath };
  }
}

function readProposedMergeManifest({ filePath, relativePath, env }) {
  let contents;
  try { contents = readFileSync(filePath, "utf8"); }
  catch { return { manifest: null, errors: ["verification manifest is missing or unreadable"] }; }
  const errors = [];
  if (env.GITHUB_OUTPUT) {
    try { appendFileSync(env.GITHUB_OUTPUT, `manifest=${relativePath}\n`); }
    catch { errors.push("verification manifest output could not be recorded"); }
  }
  try { return { manifest: JSON.parse(contents), errors }; }
  catch { return { manifest: null, errors: [...errors, "verification manifest is not valid JSON"] }; }
}

function matchesExpectedMerge(manifest, expected) {
  return isDeepStrictEqual(manifest?.proposedMerge, {
    ...expected,
    checkoutSha: expected.eventSha,
    parents: [expected.baseSha, expected.headSha],
    status: "passed",
    errors: [],
  });
}

function cleanStableManifest(manifest, expected) {
  return manifest?.headSha === expected.eventSha
    && manifest.headSha === manifest.headShaAtEnd
    && manifest?.workingTreeCleanAtStart === true
    && manifest?.workingTreeCleanAtEnd === true
    && manifest?.revisionChangedDuringRun === false
    && manifest?.sourceChangedDuringRun === false
    && typeof manifest?.sourceHashAtStart === "string"
    && manifest.sourceHashAtStart.length > 0
    && manifest.sourceHashAtStart === manifest.sourceHashAtEnd;
}

function successfulManifestGates(manifest, requiredGates) {
  const expectedIds = ["preflight", ...requiredGates.map(([id]) => id)];
  return manifest?.exitCode === 0
    && Array.isArray(manifest.gates)
    && manifest.gates.length === expectedIds.length
    && manifest.gates.every((gate, index) => gate.id === expectedIds[index] && gate.exitCode === 0);
}

export function validateProposedMergeManifest({ root, verification, expected, requiredGates, env = process.env }) {
  if (!expected) return undefined;
  const location = manifestPathFor(root, verification?.manifestPath);
  if (!location) return { status: "failed", manifestPath: null, errors: ["verification manifest path is missing or outside its run-owned directory"] };
  const { manifest, errors } = readProposedMergeManifest({ ...location, env });
  if (!manifest) return {
    status: "failed",
    manifestPath: location.relativePath,
    errors: errors.length ? errors : ["verification manifest is not a JSON object"],
  };
  const returned = { ...verification };
  delete returned.manifestPath;
  if (!isDeepStrictEqual(manifest, returned)) errors.push("on-disk verification manifest differs from verifier result");
  if (!matchesExpectedMerge(manifest, expected)) errors.push("manifest qualification does not match this event and workflow attempt");
  if (!cleanStableManifest(manifest, expected) || !successfulManifestGates(manifest, requiredGates)) errors.push("manifest does not prove a clean, stable, successful full verification");
  return { status: errors.length === 0 ? "passed" : "failed", manifestPath: location.relativePath, errors };
}

function appendProposedMergeCase(cases, mergeManifest) {
  if (!mergeManifest) return false;
  cases.push({
    id: "proposed-merge-qualification",
    requirements: [],
    boundary: "immutable-proposed-merge-manifest",
    status: mergeManifest.status,
    required: true,
    attempts: 1,
    exclusions: [],
    artifacts: mergeManifest.manifestPath ? [mergeManifest.manifestPath] : [],
    ...(mergeManifest.errors.length ? { detail: mergeManifest.errors.join("; ") } : {}),
  });
  return mergeManifest.status === "failed";
}

/** Read a collector-validated manifest. Its identity was bound to the plan
 *  and worker receipts; acceptance only consumes the resulting evidence. */
export function readCollectedVerification({ root, path }) {
  const filePath = resolve(root, path);
  const relativePath = relative(root, filePath);
  if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${sep}`)
    || !relativePath.startsWith(`${join("screenshots", "verification")}${sep}`) || basename(relativePath) !== "result.json") {
    throw new Error("--verification must name a collected result.json under screenshots/verification");
  }
  if (realpathManifestErrors(root, { manifestPath: relativePath }).length > 0) throw new Error("Collected verification manifest realpath is invalid.");
  let manifest;
  try { manifest = JSON.parse(readFileSync(filePath, "utf8")); }
  catch (error) { throw new Error(`Collected verification manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`); }
  if (manifest?.version !== 1 || !Array.isArray(manifest.gates)) throw new Error("Collected verification manifest is not a version-1 gate manifest");
  return { ...manifest, manifestPath: relativePath };
}

export function readCollectedTestEvents(verificationPath) {
  const path = join(dirname(verificationPath), "gates", "node-test-events.jsonl");
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch { throw new Error("Collected Node test-event inventory is missing or unreadable."); }
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => {
    try { return JSON.parse(line); }
    catch { throw new Error("Collected Node test-event inventory is malformed."); }
  });
}

/** One handoff contract: collected evidence must describe this checkout, this
 *  run attempt and every required gate before acceptance may run a journey. */
function gateCoverageErrors(verification, requiredGateIds) {
  const gates = Array.isArray(verification?.gates) ? verification.gates : [];
  const ids = new Set(gates.map((gate) => gate?.id));
  const missing = ["preflight", ...requiredGateIds].filter((id) => !ids.has(id));
  const failed = gates.filter((gate) => gate?.exitCode !== 0).map((gate) => gate?.id ?? "unknown");
  return [
    ...(missing.length ? [`collected evidence is missing required gates: ${missing.join(", ")}`] : []),
    ...(failed.length ? [`collected evidence has failed gates: ${failed.join(", ")}`] : []),
  ];
}

function collectorIdentityErrors(distributed, { scope, runId, runAttempt, repository }) {
  if (!distributed?.plan || !distributed?.collector) return ["collected evidence has no distributed collector identity"];
  const errors = [];
  if (distributed.plan.scope !== scope) errors.push(`collected evidence scope ${distributed.plan.scope} is not ${scope}`);
  if (runId && distributed.collector.runId !== runId) errors.push("collected evidence belongs to another workflow run");
  if (runAttempt && distributed.collector.runAttempt !== runAttempt) errors.push("collected evidence belongs to another workflow attempt");
  if (repository && distributed.plan.repository !== repository) errors.push("collected evidence belongs to another repository");
  return errors;
}

function exactGateInventoryErrors(verification, requiredGateIds) {
  const gates = Array.isArray(verification?.gates) ? verification.gates : [];
  const expectedIds = ["preflight", ...requiredGateIds];
  const actualIds = gates.map((gate) => gate?.id);
  const errors = [];
  if (gates.length !== expectedIds.length || actualIds.some((id, index) => id !== expectedIds[index])) {
    errors.push(`collected evidence gate inventory is not exactly: ${expectedIds.join(", ")}`);
  }
  if (new Set(actualIds).size !== actualIds.length) errors.push("collected evidence contains duplicate gates");
  const requiredScripts = new Map(REQUIRED_GATES);
  for (const gate of gates) {
    if (!gate || typeof gate !== "object") continue;
    if (gate.id === "preflight") {
      if (gate.script !== null) errors.push("collected evidence preflight has unexpected script identity");
      continue;
    }
    if (!requiredGateIds.includes(gate.id)) {
      errors.push(`collected evidence has an unexpected gate: ${gate.id}`);
      continue;
    }
    if (gate.script !== requiredScripts.get(gate.id)) errors.push(`collected evidence gate ${gate.id} has wrong script identity`);
  }
  return errors;
}

function artifactNameValid(name) {
  return typeof name === "string" && name.length > 0 && !name.includes("..") && !name.startsWith("/") && !name.includes("\\") && !isAbsolute(name);
}

function artifactEntryShapeErrors(entry, label) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || !artifactNameValid(entry.name)) return [`collected ${label} entry is not a plain relative path`];
  if (typeof entry.digest !== "string" || !/^[a-f0-9]{64}$/u.test(entry.digest)) return [`collected ${label} has invalid digest for ${entry.name}`];
  if (!Number.isInteger(entry.size) || entry.size < 0) return [`collected ${label} has invalid size for ${entry.name}`];
  return [];
}

function artifactEntryErrors(directory, entry, label) {
  const shapeErrors = artifactEntryShapeErrors(entry, label);
  if (shapeErrors.length) return shapeErrors;
  const path = join(directory, entry.name);
  try {
    const stats = lstatSync(path);
    if (!stats.isFile()) return [`collected ${label} is not a regular file: ${entry.name}`];
    if (stats.size > MAX_CASE_BYTES) return [`collected ${label} file exceeds its size bound: ${entry.name}`];
    if (stats.size !== entry.size) return [`collected ${label} size changed: ${entry.name}`];
    const realBase = realpathSync(directory);
    const realFile = realpathSync(path);
    if (!realFile.startsWith(`${realBase}${sep}`)) return [`collected ${label} escapes its artifact directory: ${entry.name}`];
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digest !== entry.digest) return [`collected ${label} digest changed: ${entry.name}`];
  } catch { return [`collected ${label} is missing or unreadable: ${entry.name}`]; }
  return [];
}

function listArtifactNames(directory, recursive) {
  if (!existsSync(directory)) return [];
  if (!lstatSync(directory).isDirectory()) throw new Error("artifact directory is not a regular directory");
  const names = [];
  for (const entry of readdirSync(directory, { recursive, withFileTypes: true })) {
    if (entry.isDirectory() && recursive) continue;
    if (!entry.isFile()) throw new Error(`artifact directory contains a nonregular entry: ${entry.name}`);
    const path = join(entry.parentPath ?? entry.path, entry.name);
    names.push(relative(directory, path).replaceAll("\\", "/"));
  }
  return names.sort();
}

function artifactBoundErrors(directory, inventory, label) {
  const errors = [];
  if (inventory.length > MAX_CASE_FILES) errors.push(`collected ${label} inventory exceeds its file bound`);
  let bytes = 0;
  for (const entry of inventory) {
    if (!entry || typeof entry !== "object" || !artifactNameValid(entry.name)) continue;
    try {
      const stats = lstatSync(join(directory, entry.name));
      if (!stats.isFile()) continue;
      bytes += stats.size;
      if (stats.size > MAX_CASE_BYTES) errors.push(`collected ${label} file exceeds its size bound: ${entry.name}`);
    } catch { /* per-entry validation reports missing and unreadable files. */ }
  }
  if (bytes > MAX_CASE_BYTES) errors.push(`collected ${label} inventory exceeds its size bound`);
  return errors;
}

function artifactInventoryErrors(directory, inventory, label, count) {
  if (!Array.isArray(inventory)) return [`collected ${label} inventory is missing`];
  const recursive = label === "case artifact";
  const boundErrors = artifactBoundErrors(directory, inventory, label);
  if (boundErrors.length) return boundErrors;
  let actualNames = [];
  let directoryError = null;
  try { actualNames = listArtifactNames(directory, recursive); }
  catch (error) { directoryError = [`collected ${label} directory is invalid: ${error instanceof Error ? error.message : String(error)}`]; }
  if (directoryError) return directoryError;
  const listedNames = inventory.filter((entry) => typeof entry?.name === "string").map((entry) => entry.name.replaceAll("\\", "/"));
  const unexpected = actualNames.filter((name) => !listedNames.includes(name));
  const errors = unexpected.map((name) => `collected ${label} directory contains an unlisted file: ${name}`);
  const seen = new Set();
  for (const entry of inventory) {
    errors.push(...artifactEntryErrors(directory, entry, label));
    if (entry?.name && seen.has(entry.name)) errors.push(`collected ${label} has duplicate path: ${entry.name}`);
    if (entry?.name) seen.add(entry.name);
  }
  if (count !== undefined && count !== inventory.length) errors.push(`collected ${label} inventory count does not match`);
  return errors;
}

function distributedRequirementsErrors(verification, distributed, { runId, runAttempt, headSha }) {
  if (!distributed) return [];
  const errors = [];
  if (!runId) errors.push("collected evidence requires a workflow run identity");
  if (!runAttempt) errors.push("collected evidence requires a workflow attempt identity");
  if (!headSha) errors.push("collected evidence requires a checkout revision identity");
  if (!verification.sourceHashAtStart || !verification.sourceHashAtEnd) errors.push("collected evidence has no source identity");
  if (verification.workingTreeCleanAtStart !== true || verification.workingTreeCleanAtEnd !== true) errors.push("collected evidence has a working tree that was not clean at both ends");
  return errors;
}

function checkoutIntegrityErrors(verification, headSha, root) {
  const errors = [];
  if (headSha && verification?.headSha !== headSha) errors.push("collected evidence belongs to another revision");
  if (verification?.headShaAtEnd !== verification?.headSha) errors.push("collected evidence checkout revision changed");
  if (verification?.revisionChangedDuringRun === true) errors.push("collected evidence checkout revision changed");
  if (!root) return errors;
  try {
    const actualRevision = git(root, ["rev-parse", "HEAD"]);
    if (headSha && actualRevision !== headSha) errors.push("current checkout revision does not match the required revision");
    if (verification?.headSha && actualRevision !== verification.headSha) errors.push("current checkout revision does not match collected revision");
    if (!workingTreeClean(root)) errors.push("current checkout working tree is not clean");
  } catch { errors.push("current checkout revision identity is unavailable"); }
  return errors;
}

function sourceIntegrityErrors(verification, distributed, root) {
  const errors = [];
  if (verification?.sourceHashAtStart !== verification?.sourceHashAtEnd) errors.push("collected evidence source changed during collection");
  if (verification?.sourceChangedDuringRun === true) errors.push("collected evidence source changed during collection");
  if (distributed && distributed.collector?.sourceHash !== verification?.sourceHashAtStart) errors.push("collected evidence source identity does not match the collector");
  if (!root || !distributed || !verification.sourceHashAtStart) return errors;
  try {
    if (sourceHash(root) !== verification.sourceHashAtStart) errors.push("collected evidence source identity does not match the current checkout source");
  } catch { errors.push("current checkout source identity is unavailable"); }
  return errors;
}

function eventDigestErrors(distributed, testEvents) {
  if (distributed?.collector?.eventDigest) {
    return digestOf(testEvents ?? []) === distributed.collector.eventDigest ? [] : ["collected event inventory does not match the manifest digest"];
  }
  return distributed ? ["collected evidence has no event digest"] : [];
}

function realpathManifestErrors(root, verification, manifestRoot) {
  if (!root) return [];
  if (!verification?.manifestPath) return [];
  try {
    const resolved = resolve(root, verification.manifestPath);
    const realFile = realpathSync(resolved);
    const realBase = realpathSync(manifestRoot ?? resolve(root, "screenshots", "verification"));
    if (!realFile.startsWith(`${realBase}${sep}`) || !lstatSync(resolved).isFile()) return ["collected evidence manifest is outside its run-owned directory"];
  } catch { return ["collected evidence manifest is missing or unreadable"]; }
  return [];
}

function collectedArtifactErrors(root, verification, distributed) {
  if (!distributed || typeof distributed !== "object" || Array.isArray(distributed)) return [];
  const caseInventory = distributed.caseArtifactsInventory;
  const captureInventory = distributed.capturesInventory;
  const caseCount = distributed.caseArtifacts === undefined ? 0 : distributed.caseArtifacts;
  const captureCount = distributed.captures === undefined ? 0 : distributed.captures;
  if (!root || typeof verification?.manifestPath !== "string" || !verification.manifestPath) {
    return [
      ...artifactShapeErrors(caseInventory, caseCount, "case artifact"),
      ...artifactShapeErrors(captureInventory, captureCount, "capture artifact"),
    ];
  }
  const verificationDir = dirname(resolve(root, verification.manifestPath));
  return [
    ...artifactInventoryErrors(join(verificationDir, "cases"), caseInventory === undefined ? [] : caseInventory, "case artifact", caseCount),
    ...artifactInventoryErrors(join(verificationDir, "captures"), captureInventory === undefined ? [] : captureInventory, "capture artifact", captureCount),
  ];
}

function regexFieldsErrors(record, fields, pattern, prefix) {
  return fields
    .filter((field) => typeof record[field] !== "string" || !pattern.test(record[field]))
    .map((field) => `${prefix}${field}`);
}

function verificationShapeErrors(verification, testEvents) {
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) return ["collected verification is not an object"];
  const errors = [];
  if (verification.version !== 1) errors.push("collected verification version is not 1");
  errors.push(...regexFieldsErrors(verification, ["sourceHashAtStart", "sourceHashAtEnd"], /^[a-f0-9]{64}$/u, "collected evidence has invalid "));
  errors.push(...regexFieldsErrors(verification, ["headSha", "headShaAtEnd"], /^[a-f0-9]{40}$/u, "collected evidence has invalid "));
  if (!Array.isArray(testEvents)) errors.push("collected test-event inventory is not an array");
  if (verification.manifestPath !== undefined && (typeof verification.manifestPath !== "string" || verification.manifestPath.length === 0)) errors.push("collected evidence has invalid manifestPath");
  return errors;
}

function artifactShapeErrors(inventory, count, label) {
  if (inventory === undefined && count === undefined) return [];
  const errors = [];
  if (inventory !== undefined && !Array.isArray(inventory)) errors.push(`collected ${label} inventory is missing`);
  if (count !== undefined && (!Number.isInteger(count) || count < 0)) errors.push(`collected ${label} inventory count is invalid`);
  if (Array.isArray(inventory)) {
    for (const entry of inventory) {
      errors.push(...artifactEntryShapeErrors(entry, label));
    }
    if (count !== undefined && Number.isInteger(count) && count >= 0 && count !== inventory.length) errors.push(`collected ${label} inventory count does not match`);
  }
  return errors;
}

export function collectedEvidenceErrors({ verification, testEvents, root, scope, runId, runAttempt, headSha, requiredGateIds, manifestRoot, repository }) {
  const distributed = verification?.distributed;
  return [
    ...verificationShapeErrors(verification, testEvents),
    ...gateCoverageErrors(verification, requiredGateIds),
    ...exactGateInventoryErrors(verification, requiredGateIds),
    ...(verification?.exitCode !== 0 ? ["collected evidence records a failed scope"] : []),
    ...collectorIdentityErrors(distributed, { scope, runId, runAttempt, repository }),
    ...distributedRequirementsErrors(verification ?? {}, distributed, { runId, runAttempt, headSha }),
    ...checkoutIntegrityErrors(verification, headSha, root),
    ...sourceIntegrityErrors(verification ?? {}, distributed, root),
    ...eventDigestErrors(distributed, testEvents),
    ...realpathManifestErrors(root, verification, manifestRoot),
    ...collectedArtifactErrors(root, verification, distributed),
  ];
}

function collectedVerification({ root, options, scope, runId, runAttempt, headSha, repository, requiredGateIds }) {
  if (!options.verification) return null;
  const verification = readCollectedVerification({ root, path: options.verification });
  const testEvents = readCollectedTestEvents(resolve(root, options.verification));
  const errors = collectedEvidenceErrors({ verification, testEvents, root, scope, runId, runAttempt, headSha, repository, requiredGateIds });
  return { verification, testEvents, errors };
}

/** Consume collector-validated evidence, or run the gates in this process. */
async function resolveVerification({ root, artifactDir, options, expectedMerge, runStartedMs }) {
  const scope = options.proposedMerge ? "merge" : "head";
  const { REQUIRED_GATES: requiredGates } = await import("./verify-release.mjs");
  const collected = collectedVerification({
    root, options, scope,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    headSha: git(root, ["rev-parse", "HEAD"]),
    repository: process.env.GITHUB_REPOSITORY,
    requiredGateIds: requiredGates.map(([id]) => id),
  });
  if (!collected) {
    const testEvents = [];
    const { runVerification } = await import("./verify-release.mjs");
    const verification = await runVerification({
      root,
      proposedMerge: expectedMerge,
      execute: ({ script }) => executeVerificationGate({ root, script, testEvents, artifactDir }),
    });
    return { verification, testEvents, captureFreshSinceMs: runStartedMs, rejected: false };
  }
  // Collected UI captures were produced by the UI lane before this job started.
  // Their names and digests are bound by that lane's receipt through the collector.
  return {
    verification: collected.verification,
    testEvents: collected.testEvents,
    captureFreshSinceMs: 0,
    rejected: collected.errors.length > 0 || collected.verification.exitCode !== 0,
    rejectionDetail: collected.errors.join("; "),
    caseRoot: dirname(resolve(root, options.verification)),
    collectedCaptures: join(dirname(resolve(root, options.verification)), "captures"),
  };
}

function captureSource({ root, collectedCaptures }) {
  if (collectedCaptures === undefined) return join(root, "screenshots", "ui-smoke");
  return collectedCaptures && existsSync(collectedCaptures) ? collectedCaptures : null;
}

function isBoundCapture(source, name, { collected, captureFreshSinceMs }) {
  if (!statSync(source).isFile() || !/\.(?:png|txt|ansi\.log)$/.test(name)) return false;
  return collected || statSync(source).mtimeMs >= captureFreshSinceMs;
}

function rejectedEvidenceCase({ verification, detail }) {
  return {
    id: "deterministic:collected-evidence-rejected",
    requirements: ["R16"],
    boundary: "distributed-evidence-handoff",
    status: "failed",
    required: true,
    attempts: 0,
    exclusions: [],
    artifacts: verification.manifestPath ? [verification.manifestPath] : [],
    detail: detail || "The collected distributed evidence did not validate.",
  };
}

function copyTerminalCaptures({ root, artifactDir, captureSourceDir, collected, captureFreshSinceMs, rejected }) {
  // Rejected collected evidence never promotes its captures as validated;
  // the rejected-evidence case carries the diagnostics instead.
  if (rejected && collected) return [];
  const promoted = [];
  try {
    const targetDir = join(artifactDir, "terminal");
    for (const name of captureSourceDir ? readdirSync(captureSourceDir) : []) {
      const source = join(captureSourceDir, name);
      if (!isBoundCapture(source, name, { collected, captureFreshSinceMs })) continue;
      mkdirSync(targetDir, { recursive: true });
      const target = join(targetDir, name);
      if (/\.(?:txt|ansi\.log)$/.test(name)) writeFileSync(target, sanitize(readFileSync(source, "utf8")));
      else copyFileSync(source, target);
      promoted.push(relative(root, target));
    }
  } catch {}
  return promoted;
}

async function runDeterministic({ root, artifactDir, options }) {
  const { REQUIRED_GATES } = await import("./verify-release.mjs");
  const runStartedMs = Date.now();
  const expectedMerge = proposedMergeIdentity(options);
  const { verification, testEvents, captureFreshSinceMs, rejected, rejectionDetail, caseRoot, collectedCaptures } = await resolveVerification({
    root, artifactDir, options, expectedMerge, runStartedMs,
  });
  const mergeManifest = validateProposedMergeManifest({
    root, verification, expected: expectedMerge, requiredGates: REQUIRED_GATES,
  });
  if (rejected) {
    verification.exitCode = 1;
    verification.error ??= rejectionDetail || "The collected distributed evidence did not validate.";
  }
  const testEventsArtifact = writeNodeTestEventsArtifact({ root, artifactDir, testEvents });
  if (receivedSignal) {
    return [{
      id: "deterministic:interrupted",
      requirements: [],
      boundary: "deterministic-release-gates",
      status: "failed",
      required: true,
      attempts: testEvents.length,
      exclusions: [],
      artifacts: [relative(root, testEventsArtifact)],
      detail: `The deterministic profile stopped after ${receivedSignal}; active child process groups were terminated and awaited.`,
    }];
  }
  const terminalCaptures = copyTerminalCaptures({ root, artifactDir, captureSourceDir: captureSource({ root, collectedCaptures }), collected: Boolean(collectedCaptures), captureFreshSinceMs, rejected });
  const cases = buildGateEvidenceCases({ verification, root, artifactDir, terminalCaptures, collectedRoot: caseRoot });
  if (rejected) cases.push(rejectedEvidenceCase({ verification, detail: rejectionDetail }));
  if (appendProposedMergeCase(cases, mergeManifest)) {
    await appendJourneyCases({ root, artifactDir, cases, stopDetail: "Not run after proposed-merge qualification failed: " + [verification.error, ...mergeManifest.errors].filter(Boolean).join("; ") });
    return cases;
  }
  const eventPath = relative(root, testEventsArtifact);
  const pushRevision = pushRevisionCase({ root, revision: git(root, ["rev-parse", "HEAD"]) });
  if (pushRevision) cases.push({ ...pushRevision, artifacts: [eventPath] });
  for (const target of SUPPORTING_TESTS) {
    // Rejected collected evidence earns no supporting-case credit and its
    // case artifacts are not attached as proof.
    cases.push(rejected
      ? { ...supportingTestCase({ target, testEvents: [], artifactDir, root, eventPath, caseRoot }), status: "blocked", attempts: [], artifacts: [eventPath], detail: "Not credited: collected evidence was rejected." }
      : supportingTestCase({ target, testEvents, artifactDir, root, eventPath, caseRoot }));
  }
  cases.push({
    id: "deferred:r13:stable-versioned-api",
    requirements: ["R13"],
    boundary: "stable public API contract",
    status: "deferred",
    required: false,
    attempts: [],
    exclusions: ["The installed consumer smoke covers the existing experimental API only."],
    artifacts: [eventPath],
    detail: "A stable versioned resolve-only TypeScript contract is deferred; see RELEASE-PLAN.md.",
  });
  cases.push({
    id: "node-test-event-capture",
    requirements: [],
    boundary: "unit-and-pinned-pi-integration-test-events",
    status: testEvents.length > 0 ? "passed" : "blocked",
    required: true,
    startedAt: new Date(runStartedMs).toISOString(),
    endedAt: new Date().toISOString(),
    attempts: testEvents.length,
    exclusions: ["UI verification and non-test gates do not emit Node test events."],
    artifacts: [relative(root, testEventsArtifact)],
    ...(testEvents.length === 0 ? { detail: "Neither Node test gate emitted structured per-test results." } : {}),
  });
  const hasTerminalImage = terminalCaptures.some((path) => path.endsWith(".png"));
  const hasTerminalText = terminalCaptures.some((path) => path.endsWith(".txt"));
  cases.push({
    id: "terminal-captures",
    requirements: ["R16"],
    boundary: "pinned-Pi-terminal-ui",
    status: hasTerminalImage && hasTerminalText ? "passed" : "blocked",
    required: true,
    startedAt: new Date(runStartedMs).toISOString(),
    endedAt: new Date().toISOString(),
    attempts: 1,
    exclusions: [],
    artifacts: terminalCaptures,
    ...(!(hasTerminalImage && hasTerminalText) ? { detail: "The UI gate produced no fresh terminal image and text capture for this run." } : {}),
  });
  await appendJourneyCases({ root, artifactDir, cases, stopDetail: verification.exitCode !== 0 ? "Not run after release verification failed: " + (verification.error ?? "candidate verification unsuccessful") : undefined });
  return cases;
}

async function appendJourneyCases({ root, artifactDir, cases, stopDetail }) {
  let journeys;
  try {
    ({ runJourneys: journeys } = await import("./acceptance/journeys.mjs"));
    const result = await journeys({ root, artifactDir, options: { shouldStop: () => Boolean(receivedSignal) || Boolean(stopDetail), stopDetail } });
    cases.push(...result.cases);
  } catch (error) {
    cases.push({
      id: "journeys:runner",
      requirements: [],
      boundary: "critical-user-journeys",
      status: "blocked",
      required: true,
      attempts: 0,
      exclusions: [],
      artifacts: [],
      detail: "Journey profile unavailable or failed: " + (error instanceof Error ? error.message : String(error)),
    });
  }
}

export function supportingTestCase({ target, testEvents, artifactDir, root, eventPath, caseRoot }) {
  const result = matchNamedTestEvent(testEvents, target, root);
  // Distributed runs collect case artifacts beside the scope manifest; the
  // local path keeps its own run-owned artifact directory.
  const caseArtifact = target.caseArtifact ? join(caseRoot ?? artifactDir, target.caseArtifact) : undefined;
  const hasCaseArtifact = caseArtifact ? existsSync(caseArtifact) : true;
  const status = !result ? "blocked" : !result.passed ? "failed" : !hasCaseArtifact ? "blocked" : "passed";
  return {
      id: target.id,
      requirements: [target.requirement],
      boundary: target.boundary,
      status,
      required: true,
      durationMs: result?.durationMs ?? null,
      attempts: result ? [{ durationMs: result.durationMs, result: result.passed ? "passed" : "failed", testFile: target.file, testName: target.name, ...(result.failure ? { failure: result.failure } : {}) }] : [],
      exclusions: [],
      artifacts: [eventPath, ...(hasCaseArtifact && caseArtifact ? [relative(root, caseArtifact)] : [])],
      ...(status === "failed" && result?.failure?.message ? { detail: sanitize(result.failure.message) } : {}),
      ...(status === "blocked" ? { detail: !result
        ? `The pinned test runner did not emit the exact required test result: ${target.file} — ${target.name}`
        : "The required structured parity evidence artifact was not written for this acceptance run." } : {}),
    };
}

function unknownGateCase() { return { id: "gate:unknown", requirements: ["R16"], boundary: "release-verification-gate", status: "failed", required: true, attempts: [], exclusions: [], artifacts: [], detail: "malformed release gate" }; }

function blockedGateCase(gate, gateId) {
  const detail = typeof gate.blocked === "string" && gate.blocked ? gate.blocked : typeof gate.reason === "string" && gate.reason ? gate.reason : "blocked after an earlier failure";
  return { id: "gate:" + gateId, requirements: ["R16"], boundary: "release-verification-gate", status: "blocked", required: true, attempts: [], exclusions: [], artifacts: [], detail };
}

export function buildGateEvidenceCases({ verification, root, artifactDir, terminalCaptures = [], collectedRoot }) {
  return verification.gates.map((gate) => {
    if (!gate || typeof gate !== "object") return unknownGateCase();
    const gateId = typeof gate.id === "string" ? gate.id : "unknown";
    if (gate.blocked) return blockedGateCase(gate, gateId);
    const sourceLog = typeof gate.logPath === "string" ? join(root, gate.logPath) : "";
    let artifact = null;
    try {
      const logText = sanitize(readFileSync(sourceLog, "utf8"));
      const target = join(artifactDir, "gates", gateId + ".log");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, logText);
      artifact = relative(root, target);
    } catch {}
    const networkPath = typeof gate.script === "string" && gate.script ? join(gateDirectory(collectedRoot ?? artifactDir, gate.script), "network-violations.log") : null;
    return {
      id: "gate:" + gateId,
      requirements: ["R16"],
      // Retained evidence identifier: read by ci-report.mjs and present in
      // recorded report fixtures, so it is not renamed for cosmetic accuracy.
      // The preflight gate may carry additional checks over time without
      // changing this id.
      boundary: gateId === "preflight" ? "installed-tool-preflight" : "release-verification-gate",
      status: gate.exitCode === 0 ? "passed" : "failed",
      required: true,
      startedAt: gate.startedAt,
      endedAt: gate.endedAt,
      attempts: gate.script === null ? 0 : 1,
      exclusions: [],
      artifacts: [
        ...(artifact ? [artifact] : []),
        ...(networkPath && existsSync(networkPath) ? [relative(root, networkPath)] : []),
        ...(gateId === "pinned-pi-ui" ? terminalCaptures : []),
      ],
      detail: typeof gate.logPath === "string" ? gate.logPath : "release verification log",
    };
  });
}

export function writeNodeTestEventsArtifact({ root, artifactDir, testEvents }) {
  const target = join(artifactDir, "gates", "node-test-events.jsonl");
  mkdirSync(dirname(target), { recursive: true });
  const lines = testEvents.map((event) => JSON.stringify(sanitizeJsonEvent({
    ...event,
    file: typeof event?.file === "string" && event.file.startsWith(root) ? relative(root, event.file) : event?.file,
  })));
  writeFileSync(target, lines.join("\n") + "\n");
  return target;
}

export function pushRevisionCase({ root, env = process.env, revision }) {
  if (env.GITHUB_EVENT_NAME !== "push") return null;
  const result = { id: "push-revision", requirements: ["R16"], boundary: "push-event revision binding", status: "failed", required: true, attempts: 1, exclusions: [], artifacts: [] };
  try {
    if (typeof env.GITHUB_EVENT_PATH !== "string") throw new Error("push event payload path is unavailable");
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    const sha = /^[a-f0-9]{40}$/;
    const before = event?.before;
    const after = event?.after;
    if (!(typeof before === "string" && (sha.test(before) || before === "0".repeat(40)))) throw new Error("push event before is not a full commit SHA or all-zero first-push marker");
    if (typeof after !== "string" || !sha.test(after) || after !== revision || git(root, ["rev-parse", "HEAD"]) !== after) {
      throw new Error("push event after SHA does not match the checked-out candidate revision");
    }
    return { ...result, status: "passed", detail: JSON.stringify({ before, after }) };
  } catch (error) {
    return { ...result, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function executeProfile(profile, context) {
  if (profile === "deterministic") return runDeterministic(context);
  const modulePath = PROFILE_FILES[profile];
  try {
    const { runProfile } = await import(modulePath);
    const result = await runProfile(context);
    if (!result || !Array.isArray(result.cases)) throw new Error("Profile did not return a cases array");
    return result.cases;
  } catch (error) {
    return [{
      id: profile + ":runner",
      requirements: [],
      boundary: profile + "-profile",
      status: "blocked",
      required: true,
      attempts: 0,
      exclusions: [],
      artifacts: [],
      detail: "Profile unavailable or failed: " + (error instanceof Error ? error.message : String(error)),
    }];
  }
}

function normalizeCases(cases, root) {
  const valid = new Set(["passed", "failed", "blocked", "missing", "deferred"]);
  return cases.map((item, index) => {
    const durationMs = Number.isFinite(item.durationMs)
      ? item.durationMs
      : item.startedAt && item.endedAt ? Date.parse(item.endedAt) - Date.parse(item.startedAt) : null;
    return {
      order: index + 1,
      id: String(item.id ?? "case-" + (index + 1)),
      requirements: Array.isArray(item.requirements) ? item.requirements : [],
      boundary: item.boundary ?? "unspecified",
      status: valid.has(item.status) ? item.status : "failed",
      required: item.required !== false,
      startedAt: item.startedAt ?? null,
      endedAt: item.endedAt ?? null,
      durationMs,
      attempts: item.attempts ?? 0,
      exclusions: Array.isArray(item.exclusions) ? item.exclusions : [],
      artifacts: Array.isArray(item.artifacts) ? item.artifacts.map((path) => path.startsWith(root) ? relative(root, path) : path) : [],
      ...(typeof item.detail === "string" && item.detail ? { detail: sanitize(item.detail) } : {}),
    };
  });
}

export async function runAcceptance(argv = process.argv.slice(2), runtime = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n" + usage() + "\n");
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(usage() + "\n");
    return;
  }

  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const artifactDir = join(root, "screenshots", "acceptance", runId);
  mkdirSync(artifactDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const before = {
    revision: git(root, ["rev-parse", "HEAD"]),
    sourceFingerprint: sourceFingerprint(root),
    dirtyPaths: gitTruth(root),
  };
  const toolVersions = installedToolVersions(root);
  let cases;
  const removeSignalHandlers = registerTerminationHandlers();
  try {
    cases = normalizeCases(await executeProfile(options.profile, { root, artifactDir, options }), root);
  } catch (error) {
    cases = normalizeCases([{
      id: options.profile + ":runner",
      requirements: [],
      boundary: options.profile + "-profile",
      status: "failed",
      required: true,
      attempts: 0,
      exclusions: [],
      artifacts: [],
      detail: error instanceof Error ? error.message : String(error),
    }], root);
  }
  const receivedRunSignal = removeSignalHandlers();
  const after = {
    revision: git(root, ["rev-parse", "HEAD"]),
    sourceFingerprint: sourceFingerprint(root),
    dirtyPaths: gitTruth(root),
  };
  const candidateChanged = before.revision !== after.revision || before.sourceFingerprint !== after.sourceFingerprint;
  const candidateDirty = before.dirtyPaths.length > 0 || after.dirtyPaths.length > 0;
  cases.push({
    order: cases.length + 1,
    id: "candidate-stable",
    requirements: ["R16"],
    boundary: "source-provenance",
    status: candidateChanged || candidateDirty ? "failed" : "passed",
    required: true,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: null,
    attempts: 1,
    exclusions: [],
    artifacts: [],
    ...(candidateChanged || candidateDirty ? { detail: "Source changed or the working tree was dirty; run again on a clean, frozen candidate." } : {}),
  });
  const summary = summarizeCases(cases);
  const evidence = {
    schemaVersion: 1,
    profile: options.profile,
    startedAt,
    endedAt: new Date().toISOString(),
    exitCode: summary.exitCode,
    source: {
      revisionAtStart: before.revision,
      revisionAtEnd: after.revision,
      fingerprintAtStart: before.sourceFingerprint,
      fingerprintAtEnd: after.sourceFingerprint,
      dirtyPathsAtStart: before.dirtyPaths,
      dirtyPathsAtEnd: after.dirtyPaths,
      changedDuringRun: before.revision !== after.revision || before.sourceFingerprint !== after.sourceFingerprint,
    },
    toolVersions,
    options: options.profile === "live" ? {
      allowModels: options.allowModels,
      maxRequestsPerModel: options.maxRequestsPerModel,
      deadlineSeconds: options.deadlineSeconds,
      credentials: "Pi-managed; values not recorded",
    } : {},
    summary,
    cases,
  };
  const evidencePath = join(artifactDir, "evidence.json");
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
  let ciReportFailed = false;
  try {
    exportCiReportIfConfigured({ isMain: runtime.isMain === true, profile: options.profile, evidence, artifactDir });
  } catch (error) {
    ciReportFailed = true;
    process.stderr.write(`CI report export failed; acceptance evidence is preserved at ${relative(root, evidencePath)}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.stdout.write("Acceptance " + options.profile + ": " + (summary.exitCode === 0 ? "passed" : "failed") +
    " (" + summary.passed + " passed, " + summary.failed + " failed, " + summary.blocked + " blocked)\n");
  process.stdout.write("Evidence: " + relative(root, join(artifactDir, "evidence.json")) + "\n");
  process.exitCode = receivedRunSignal ? signalExitCode(receivedRunSignal) : ciReportFailed ? 1 : summary.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runAcceptance(process.argv.slice(2), { isMain: true });
}
