// Replay fault control for G03 (P1): fault-sensitivity bindings for replay guards.
//
// This module is a *scratch/process* helper, not a runtime dependency of any
// production code. It executes the controlled fault proof that binds the
// existing replay-safety assertions in tests/integration/auto-virtual.test.mjs
// and tests/integration/reliability-v2-auto.test.mjs to the production guards
// in index.ts.
//
// GUARD INVENTORY (index.ts):
//   - isSideEffectFreeAllowanceFailure — proves a failed attempt had no
//     output/tool results/queued work before allowance recovery.
//   - autoBoundaryStillActive — confirms the original user boundary is still
//     the active turn.
//   - allowanceRetryBoundaryStillSafe — re-checks the boundary immediately
//     before dispatching the prepared allowance retry.
//
// There is no committed source hash. The proof captures the candidate's current
// index.ts at start and uses those exact bytes for the pristine, mutated and
// restored phases, so an unrelated `index.ts` edit needs no baseline update:
// behavior is verified, not bytes. Failure modes are positional, not approval
// based — a mutator whose anchor is missing or ambiguous, whose body brace cannot
// be resolved inside its own function, or whose mutation changes nothing fails
// before any phase runs. Body braces are resolved from the guard's signature
// (parameters, then return type, comments and literals skipped) rather than by
// searching for the next `{\n`, which could reach a neighbouring function.
//
// CONTROLLED FAULT PROOF (performed in a disposable scratch copy, never in the
// committed tree; reproduces /Users/mak/.paseo/delivery/g03-replay-fault/proof.log):
//   1. COPY    — build a private scratch tree: symlink every repository entry
//      except index.ts and tests, copy index.ts and tests/ so the test file's
//      ROOT resolves inside the scratch tree.
//   2. GREEN   — run the named replay assertion against the pristine copied
//      index.ts. It must pass (proves the harness and baseline are healthy).
//   3. MUTATE  — inject a bounded source fault (see REPLAY_GUARD_MUTATORS), or
//      activate an explicitly declared temporary-fixture fault for that proof.
//   4. RED     — run the SAME named assertion against the mutant. It must fail
//      with the meaningful AssertionError message below, NOT a syntax/startup
//      failure and NOT a timeout that merely printed matching text.
//   5. RESTORE — write the original bytes back into the scratch tree, confirm
//      the restored hash matches the baseline, rerun the assertion (GREEN),
//      and confirm the committed index.ts was never modified.
//
// OWNED PROCESS LIFECYCLE (the correction this helper now enforces):
//   - Each nested run is spawned as the leader of a process group this module
//     owns (the reusable spawnOwned/closeTracking/stopChild pattern from
//     tests/fixtures/child-auto-inline-harness.mjs; shared helpers are not
//     edited). The owned group id is captured at creation.
//   - Every run is terminated and its close event observed before the receipt
//     is returned. A run is only trustworthy when the group is independently
//     proven dead (processGroupExists === false). A clean exit or a close event
//     alone proves nothing about descendants.
//   - The scratch tree is reclaimed only after every owned group is proven
//     dead. When ownership cannot be verified (denied signal, unknown
//     descendant) the scratch is retained with its ownership and paths and the
//     pending assertion failure is preserved rather than replaced by a delete
//     error.
//
// The caller selects a proof with the FAULT_PROOFS spec; the default is the
// original isSideEffectFreeAllowanceFailure output-effect proof.
//
// No live provider calls. No arbitrary replay in production. Scratch is private
// (mkdtemp, mode 0700), created and reclaimed by this helper; receipts are
// recorded from the real child processes, and no PID is ever guessed or killed.

import { createHash } from "node:crypto";
import { cpSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { processGroupExists } from "../../scripts/acceptance/core.mjs";
import { closeTracking, cleanupFailure, detachOwnedHandles, spawnOwned } from "./child-auto-inline-harness.mjs";

// Guards every replay proof must keep targeting. Mutators locate them by anchor;
// the integration anchor asserts each one still exists in production source.
export const REPLAY_GUARD_FUNCTIONS = [
  "isSideEffectFreeAllowanceFailure",
  "allowanceRetryBoundaryStillSafe",
  "autoBoundaryStillActive",
];

// Each PROVEN pair has an executable fault reaching its exact named assertion.
// A compound fault covers one semantic claim across redundant enforcement;
// it does not attribute sensitivity to each guard. OUTSTANDING means unproven.
// `mutation` records direction; `remainingEvidence` states what is still missing.
export const NAMED_REPLAY_ASSERTIONS = [
  {
    testFile: "tests/integration/auto-virtual.test.mjs",
    testName: "does not replay a failed Auto turn after the provider emitted output",
    guard: "isSideEffectFreeAllowanceFailure",
    mutation: "return [assistantEntryId]",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/auto-virtual.test.mjs",
    testName: "does not replay an allowance failure after a synthetic tool side effect",
    guard: "autoBoundaryStillActive",
    mutation: "return false",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/auto-virtual.test.mjs",
    testName: "does not replay an unsafe tool turn and dispatches its queued follow-up once on a distinct provider",
    guard: null,
    mutation: null,
    status: "OUTSTANDING",
    remainingEvidence: "Fault isolation established that a compound side-effect/ownership/queue mutation still lets retryAllowanceFailure prepare an alternate, but Pi's host continuation is owned by the queued follow-up: select() consumes an allowance token only for request.reason === 'user' with the original auto boundary. No provider request follows the prepared retry, so continuation-admission fault sensitivity cannot be produced without changing host behavior.",
  },
  ...["authority-500-quota", "authority-500-rate-code"].map((model) => ({
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: `keeps ${model} an ordinary failure in v1 Auto \\(model scope\\)`,
    guard: "diagnosticBecomesRetryAuthority",
    mutation: "promote a pending diagnostic to allowance evidence at the recovery authorization boundary only",
    status: "PROVEN",
  })),
  ...["v1", "v2"].map((mode) => ({
    testFile: "tests/integration/auto-virtual.test.mjs",
    testName: `does not retry a queued steering message after tool activity in ${mode}`,
    guard: "consumedSteeringBoundary",
    mutation: "remove the consumed steering boundary guard",
    status: "PROVEN",
  })),
  // reliability-v2-auto titles are mode-parameterized; each concrete mode is listed.
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "retries one zero-effect allowance failure with a configured alternate in v1 Auto",
    guard: "allowanceRetryBoundaryStillSafe",
    mutation: "return false",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "retries one zero-effect allowance failure with a configured alternate in v2 Auto",
    guard: "allowanceRetryBoundaryStillSafe",
    mutation: "return false",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "does not dispatch allowance alternate after manual model selection changes ownership generation",
    guard: "ownershipGenerationFixtureControl",
    mutation: "temporary fixture fault omits RPC set_model; alternate reaches named no-alternate assertion and turns RED",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "does not dispatch allowance alternate after intervening queued follow-up",
    guard: "queuedActivityFixtureControl",
    mutation: "temporary fixture fault omits RPC follow_up; alternate reaches named no-alternate assertion and turns RED",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "does not dispatch allowance alternate after abort at deterministic pre-settlement barrier",
    guard: "allowanceAbortFixtureControl",
    mutation: "scratch fixture fault releases the barrier without sending RPC abort; alternate request makes named no-alternate assertion RED",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "keeps the failed response's exact null context-edit lineage before Auto recovery",
    guard: "nullEditLineageV2",
    mutation: "insert a second null edit before recovery and bypass only the retry-time omission recheck",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "stops after the single alternate allowance attempt in v1 Auto",
    guard: "singleAlternateV1",
    mutation: "compound empty-recovery lineage fault; not individual-guard sensitivity",
    status: "PROVEN",
  },
  {
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "stops after the single alternate allowance attempt in v2 Auto",
    guard: "singleAlternateV2",
    mutation: "compound empty-recovery lineage fault; not individual-guard sensitivity",
    status: "PROVEN",
  },
];

/** The original proof; kept as the default so existing callers stay unchanged. */
export const FAULT_PROOF = {
  guard: "isSideEffectFreeAllowanceFailure",
  testFile: "tests/integration/auto-virtual.test.mjs",
  testName: "does not replay a failed Auto turn after the provider emitted output",
  redAssertionMessage: "the failed allowance/output-effect turn must not dispatch to an alternate",
};

/** Named fault × assertion proofs executed by the anchor tests. */
export const FAULT_PROOFS = {
  sideEffectFreeAllowanceOutputEffect: FAULT_PROOF,
  allowanceRetryBoundaryV2: {
    guard: "allowanceRetryBoundaryStillSafe",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "retries one zero-effect allowance failure with a configured alternate in v2 Auto",
    redAssertionMessage: "the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.",
  },
  allowanceAbortBoundary: {
    guard: "allowanceAbortFixtureControl",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "does not dispatch allowance alternate after abort at deterministic pre-settlement barrier",
    fixtureFaultEnv: { BIFROST_TEST_FAULT_RELEASE_BEFORE_ABORT: "1" },
    redAssertionMessage: "abort at the settlement barrier must suppress alternate dispatch",
  },
  ownershipGenerationBoundary: {
    guard: "ownershipGenerationFixtureControl",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "does not dispatch allowance alternate after manual model selection changes ownership generation",
    fixtureFaultEnv: { BIFROST_TEST_FAULT_SKIP_OWNERSHIP_CHANGE: "1" },
    redAssertionMessage: "the failed user boundary receives no alternate generation",
  },
  queuedActivityBoundary: {
    guard: "queuedActivityFixtureControl",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "does not dispatch allowance alternate after intervening queued follow-up",
    fixtureFaultEnv: { BIFROST_TEST_FAULT_SKIP_QUEUED_ACTIVITY: "1" },
    redAssertionMessage: "the failed user boundary receives no alternate generation",
  },
  nullEditLineageV2: {
    guard: "nullEditLineageV2",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: "keeps the failed response's exact null context-edit lineage before Auto recovery",
    redAssertionMessage: "Pi must place exactly the failed response's null projection edit before the recovered result",
  },
  autoBoundaryToolSideEffect: {
    guard: "autoBoundaryStillActive",
    testFile: "tests/integration/auto-virtual.test.mjs",
    testName: "does not replay an allowance failure after a synthetic tool side effect",
    redAssertionMessage: "Pi must execute the provider-requested synthetic tool",
  },
};

for (const mode of ["v1", "v2"]) {
  FAULT_PROOFS[`consumedSteering${mode.toUpperCase()}`] = {
    guard: "consumedSteeringBoundary",
    testFile: "tests/integration/auto-virtual.test.mjs",
    testName: `does not retry a queued steering message after tool activity in ${mode}`,
    redAssertionMessage: "queued steering after tool activity must not be replayed to an alternate",
  };
}

// Adds one scratch-only duplicate null edit. The retry-time bypass keeps
// dispatch alive so the named Pi lineage assertion, not admission, sees RED.
function corruptNullEditLineage(source) {
  const edit = "entries: [{ type: \"context_edit\", targetId: pending.assistantEntryId, replacement: null }]";
  if (source.split(edit).length !== 2) throw new Error("null-edit lineage fault requires one exact return entry");
  return injectGuardStatement(
    source.replace(edit, "entries: [{ type: \"context_edit\", targetId: pending.assistantEntryId, replacement: null }, { type: \"context_edit\", targetId: pending.assistantEntryId, replacement: null }]"),
    "isSideEffectFreeAllowanceFailure",
    "if (requireCurrentOmitted) return [assistantEntryId];",
  );
}

// Restrictive first-retry sensitivity is separate from the compound limit fault.
FAULT_PROOFS.allowanceRetryBoundaryV1 = {
  ...FAULT_PROOFS.allowanceRetryBoundaryV2,
  testName: "retries one zero-effect allowance failure with a configured alternate in v1 Auto",
  redAssertionMessage: "the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched."
};

for (const mode of ["v1", "v2"]) {
  FAULT_PROOFS[`singleAlternate${mode.toUpperCase()}`] = {
    guard: `singleAlternate${mode.toUpperCase()}`,
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName: `stops after the single alternate allowance attempt in ${mode} Auto`,
    redAssertionMessage: "Bifrost must stop after one alternate, without trying a third model",
  };
}

for (const model of ["authority-500-quota", "authority-500-rate-code"]) {
  const suffix = model === "authority-500-quota" ? "Quota" : "RateCode";
  const testName = `keeps ${model} an ordinary failure in v1 Auto \\(model scope\\)`;
  FAULT_PROOFS[`diagnosticBecomesRetryAuthority${suffix}`] = {
    guard: "diagnosticBecomesRetryAuthority",
    testFile: "tests/integration/reliability-v2-auto.test.mjs",
    testName,
    redAssertionMessage: "neither allowance opt-in nor diagnostic quota prose authorizes another generation",
  };
}

// One semantic fault forgets the per-boundary recovery limit across its
// redundant representations. It preserves tool/output/queue/abort checks;
// it does not prove each redundant guard individually fault-sensitive.
function permitRepeatedEmptyRecovery(source, v2) {
  const edits = [
    ['if (`${String(message.provider)}/${String(message.model)}` !== failedModelKey\n          || message.stopReason', 'if (message.stopReason'],
    ['if (previousAttempt?.entryId === boundary.entryId && previousAttempt.userMessage.deref() === boundary.message) {', 'if (false) {'],
    ...(v2 ? [['retryEligible: activeRouteOrigin === "automatic" || activeRouteOrigin === "explicit_tier",', 'retryEligible: true,']] : []),
  ];
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw new Error(`compound recovery fault requires one exact anchor: ${before}`);
    source = source.replace(before, after);
  }
  return source;
}

/** Injected fault per guard. `return false` proves the guard's restrictive half
 * (the assertion depends on the guard permitting the safe path). */
export const REPLAY_GUARD_MUTATORS = {
  consumedSteeringBoundary: (source) => {
    const guard = "    if (!activity || activity.multipleUsers || activity.firstUser !== boundary.message) return undefined;\n";
    if (source.split(guard).length !== 2) throw new Error("consumed steering fault requires one exact guard");
    return source.replace(guard, "");
  },
  singleAlternateV1: (source) => permitRepeatedEmptyRecovery(source, false),
  singleAlternateV2: (source) => permitRepeatedEmptyRecovery(source, true),
  isSideEffectFreeAllowanceFailure: (source) => injectGuardStatement(source, "isSideEffectFreeAllowanceFailure", "return [assistantEntryId];"),
  allowanceRetryBoundaryStillSafe: (source) => injectGuardStatement(source, "allowanceRetryBoundaryStillSafe", "return false;"),
  nullEditLineageV2: corruptNullEditLineage,
  autoBoundaryStillActive: (source) => injectGuardStatement(source, "autoBoundaryStillActive", "return false;"),
  // Recovery-authorization fault: promote a pending diagnostic only inside the
  // retry path and at pending registration. The named native assertion must
  // detect the unauthorized alternate generation, not merely a circuit change.
  diagnosticBecomesRetryAuthority: (source) => {
    const edits = [
      ["    const { failedModelKey, requestedTier, observation, receipt } = pending;",
       `    const { failedModelKey, requestedTier, observation, receipt } = pending;
    if (observation && (observation.category === "unknown" || observation.category === "overload")) {
      observation.category = "allowance_exhausted";
      observation.categoryEvidence = "text_heuristic";
    }`],
      ["        if (routeProof && allowanceEvidence) {", "        if (routeProof && (allowanceEvidence ?? observation)) {"],
      ["            observation: allowanceEvidence,", "            observation: allowanceEvidence ?? observation,"],
    ];
    for (const [before, after] of edits) {
      if (source.split(before).length !== 2) throw new Error(`retry authority fault anchor: ${before}`);
      source = source.replace(before, after);
    }
    return source;
  },
};

/**
 * Index of the brace that opens `guard`'s body, resolved from the TypeScript AST.
 *
 * A text scan cannot answer "which brace opens this declaration's body". The
 * signature may carry a return-type literal, the body may open with a comment,
 * and a standalone block or the next function can follow it immediately; each
 * heuristic that closed one of those gaps opened another, and a brace search that
 * lands one function late still looks like a single clean insertion. The parser
 * answers the question directly, ships as a devDependency, and is already used by
 * scripts/crap-report.mjs. Zero or duplicate declarations, a declaration without
 * a block body, and any shape the parser cannot represent fail closed.
 */
function guardBodyBraceIndex(source, guard) {
  const sourceFile = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, false);
  const declarations = [];
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === guard) declarations.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (declarations.length === 0) throw new Error(`replay guard anchor not found: ${guard}`);
  if (declarations.length > 1) {
    throw new Error(`replay guard anchor is ambiguous (${declarations.length} matches): ${guard}`);
  }
  const [declaration] = declarations;
  if (!declaration.body || !ts.isBlock(declaration.body)) {
    throw new Error(`replay guard has no body to mutate (declaration only): ${guard}`);
  }
  const bodyBrace = declaration.body.getStart(sourceFile);
  if (source[bodyBrace] !== "{") throw new Error(`replay guard body brace not found: ${guard}`);
  return bodyBrace;
}

/** Unit under test for the targeting contract: a mutant is the candidate with
 * exactly one statement inserted at the intended guard's body opening. */
export function injectGuardStatement(source, guard, statement) {
  const bodyBrace = guardBodyBraceIndex(source, guard);
  const injected = `\n    ${statement}`;
  const mutant = `${source.slice(0, bodyBrace + 1)}${injected}${source.slice(bodyBrace + 1)}`;
  // Confinement by construction: the mutant is the candidate with exactly one
  // insertion at the guard's own body opening, so every byte outside that
  // declaration — return-type annotations, standalone blocks, neighbouring
  // functions — is unchanged.
  if (mutant.slice(0, bodyBrace + 1) !== source.slice(0, bodyBrace + 1)
    || mutant.slice(bodyBrace + 1 + injected.length) !== source.slice(bodyBrace + 1)) {
    throw new Error(`replay guard fault did not land in ${guard}`);
  }
  if (mutant.split(statement).length !== source.split(statement).length + 1) {
    throw new Error(`replay guard fault statement is not uniquely introduced in ${guard}`);
  }
  return mutant;
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Inject `return [assistantEntryId];` at the entry of
 * isSideEffectFreeAllowanceFailure so every call approves the failed attempt.
 * Throws if the function anchor is missing.
 */
export function mutateReplayGuard(source) {
  return REPLAY_GUARD_MUTATORS.isSideEffectFreeAllowanceFailure(source);
}

/**
 * Build a private scratch copy of `root` where index.ts and tests/ are real
 * files (so the copied test file computes its ROOT inside the scratch tree) and
 * every other repository entry is symlinked. Returns the scratch path.
 */
export function createReplayScratchTree(root, scratchPrefix = "bifrost-g03-fault-") {
  const scratch = mkdtempSync(join(tmpdir(), scratchPrefix));
  for (const entry of readdirSync(root)) {
    if (["node_modules", "index.ts", "tests"].includes(entry)) continue;
    symlinkSync(join(root, entry), join(scratch, entry));
  }
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"));
  copyFileSync(join(root, "index.ts"), join(scratch, "index.ts"));
  cpSync(join(root, "tests"), join(scratch, "tests"), { recursive: true });
  return scratch;
}

/**
 * Run one named replay assertion in `scratch` under an owned process group.
 * Spawns the nested runner detached as its own group leader (captured at
 * creation), bounds the run, then always terminates the group and records
 * whether its death was independently verified. `command`/`args` are injectable
 * so focused lifecycle controls can drive private CLI fixtures. `onOwned` is
 * invoked synchronously with the owned group id the instant the leader exists,
 * before any await can throw, so a caller can retain ownership even when the
 * runner never reaches its return. Returns the process receipt; it never
 * deletes anything.
 */
export async function runNamedReplayAssertion({
  scratch,
  testFile,
  testName,
  timeoutMs = 180_000,
  terminationGraceMs = 2_000,
  env = process.env,
  command = process.execPath,
  args,
  onOwned,
} = {}) {
  const childEnv = { ...env };
  // A nested `node --test` must not inherit the runner's child marker.
  delete childEnv.NODE_TEST_CONTEXT;
  // Keep the outer acceptance event stream clean; the nested run has its own.
  delete childEnv.BIFROST_ACCEPTANCE_EVENTS;
  const resolvedArgs = args ?? [
    "--test",
    "--experimental-strip-types",
    `--test-name-pattern=${testName}`,
    testFile,
  ];
  const child = spawnOwned(command, resolvedArgs, {
    cwd: scratch,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Ownership is captured at creation, before any later await can throw.
  const ownedGroup = child.pid;
  if (typeof onOwned === "function") onOwned(ownedGroup);

  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => { stdout += chunk; });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });

  let timedOut = false;
  let timer;
  const bounded = new Promise((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve({ code: null, signal: null }); }, timeoutMs);
  });
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const failedToSpawn = new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, spawnError: error }));
  });
  const outcome = await Promise.race([closed, failedToSpawn, bounded]);
  clearTimeout(timer);

  // Always terminate and verify ownership, even after a clean close: a close
  // event says nothing about a descendant that inherited the pipes.
  const lifecycle = closeTracking(child);
  const verified = await lifecycle.terminate(terminationGraceMs);
  if (!verified) detachOwnedHandles(child);
  return {
    timedOut,
    status: timedOut || outcome.spawnError ? null : outcome.code,
    signal: timedOut || outcome.spawnError ? null : outcome.signal,
    stdout,
    stderr,
    spawnError: outcome.spawnError ?? null,
    ownedGroup,
    verified,
    scratchPaths: [scratch],
  };
}

function lifecycleError(message, receipt, cleanupUnverified = false) {
  const error = new Error(cleanupUnverified ? cleanupFailure(message, false) : message);
  error.kind = "g03-replay-fault-lifecycle";
  error.verified = receipt?.verified !== false;
  error.timedOut = receipt?.timedOut === true;
  error.ownedGroup = receipt?.ownedGroup ?? null;
  error.scratchPaths = receipt?.scratchPaths ?? [];
  return error;
}

/** Validate one GREEN phase receipt. Throws when the run is not a clean,
 * verified single-pass. */
export function assertAssertionGreen(receipt, phase) {
  if (receipt.timedOut) {
    throw lifecycleError(`G03 replay fault proof expected GREEN in ${phase} but the owned run exceeded its bounded window`, receipt);
  }
  if (receipt.spawnError) {
    throw lifecycleError(`G03 replay fault proof expected GREEN in ${phase} but the owned run failed to spawn: ${receipt.spawnError.message}`, receipt);
  }
  if (receipt.verified === false) {
    throw lifecycleError(`G03 replay fault proof expected GREEN in ${phase} but the owned process group cleanup could not be verified`, receipt, true);
  }
  const output = `${receipt.stdout}\n${receipt.stderr}`;
  if (receipt.status !== 0) {
    throw new Error(`G03 replay fault proof expected GREEN in ${phase} but exit was ${receipt.status}:\n${output}`);
  }
  if (!/^ℹ pass 1$/mu.test(output) || /^ℹ fail [1-9]/mu.test(output)) {
    throw new Error(`G03 replay fault proof expected exactly one passing assertion in ${phase}:\n${output}`);
  }
}

/** Validate one RED phase receipt. A timeout, a spawn failure or an unverified
 * owned-group cleanup is never valid RED evidence, even when the partial output
 * happens to contain the expected message text. */
export function assertAssertionRed(receipt, redAssertionMessage) {
  const output = `${receipt.stdout}\n${receipt.stderr}`;
  if (receipt.timedOut) {
    throw lifecycleError(`G03 replay fault proof expected RED but the owned run timed out; matching text is not valid RED evidence:\n${output}`, receipt);
  }
  if (receipt.spawnError) {
    throw lifecycleError(`G03 replay fault proof expected RED but the owned run failed to spawn: ${receipt.spawnError.message}`, receipt);
  }
  if (receipt.verified === false) {
    throw lifecycleError("G03 replay fault proof expected RED but the owned process group cleanup could not be verified", receipt, true);
  }
  if (receipt.status === 0) {
    throw new Error(`G03 replay fault proof expected RED but the mutant assertion passed:\n${output}`);
  }
  if (!/AssertionError/u.test(output)) {
    throw new Error(`G03 replay fault proof RED was not an AssertionError (syntax/startup?):\n${output}`);
  }
  if (!output.includes(redAssertionMessage)) {
    throw new Error(`G03 replay fault proof RED missing expected message ${JSON.stringify(redAssertionMessage)}:\n${output}`);
  }
}

/** Reclaim a scratch path only while its owned group is independently proven
 * dead. Refuses and names the live group otherwise. */
export function removeScratchAfterVerifiedGroupDeath(paths, ownedGroup) {
  const unique = [...new Set(paths)];
  if (!Number.isInteger(ownedGroup) || ownedGroup <= 0) {
    throw new Error(`refusing to delete scratch without owned-group ownership: ${unique.join(",")}`);
  }
  if (processGroupExists(ownedGroup)) {
    throw new Error(`refusing to delete scratch while owned process group ${ownedGroup} still alive: ${unique.join(",")}`);
  }
  for (const path of unique) rmSync(path, { recursive: true, force: true });
}

/** Decide reclaim vs. retain for a finished proof. Ownership is the union of
groups captured at creation and groups reported by receipts, so a run that
throws after spawning is still covered. Reclaim requires every started run to
have produced a verified receipt AND every owned group to be absent: any
incomplete/unknown receipt is treated as unverified and retained. A pending
assertion failure is never masked by a delete error. Returns
{ retained, ownedGroups, throwError }. */
function finalizeScratchLifecycle({ scratch, keepScratch, receipts, ownedGroupsAtCreation, startedRuns, pendingError }) {
  const ownedGroups = [...new Set([
    ...ownedGroupsAtCreation,
    ...receipts.map((receipt) => receipt?.ownedGroup).filter((group) => Number.isInteger(group) && group > 0),
  ])];
  if (keepScratch) return { retained: true, ownedGroups, throwError: null };
  const everyStartedRunReturned = startedRuns > 0 && receipts.length === startedRuns;
  const unverified = !everyStartedRunReturned
    || receipts.some((receipt) => !receipt || receipt.verified !== true);
  const liveGroups = ownedGroups.filter((group) => processGroupExists(group));
  if (unverified || liveGroups.length > 0) {
    const detail = liveGroups.length > 0 ? liveGroups.join(",") : "(unverified)";
    if (pendingError) return { retained: true, ownedGroups, verified: false, throwError: null };
    const error = new Error(`G03 replay fault proof retained scratch ${scratch}: owned process group ${detail} not proven dead`);
    error.scratch = scratch;
    error.scratchRetained = true;
    error.ownedGroups = ownedGroups;
    error.verified = false;
    return { retained: true, ownedGroups, throwError: error };
  }
  try {
    rmSync(scratch, { recursive: true, force: true });
    if (existsSync(scratch)) throw new Error(`G03 replay fault proof could not remove scratch ${scratch}`);
  } catch (error) {
    if (pendingError) return { retained: true, ownedGroups, throwError: null };
    error.scratch = scratch;
    error.scratchRetained = true;
    error.ownedGroups = ownedGroups;
    return { retained: true, ownedGroups, throwError: error };
  }
  return { retained: false, ownedGroups, throwError: null };
}

/**
 * Execute the copy-fault-load-assert-restore proof and return a receipt.
 * Fault may alter scratch production source or activate a declared test-fixture
 * fault; every nested run is owned, bounded and group-verified before its
 * result is trusted. The scratch tree is reclaimed only after all owned groups
 * are proven dead; otherwise it is retained with ownership preserved.
 *
 * `runAssertion`/`runOptions` are injectable so focused lifecycle controls can
 * drive private owned fixtures through the exact same finalization path. Any
 * injected runner must call `onOwned(groupId)` at creation; ownership is also
 * captured from the default runner before its result is awaited. If a runner
 * throws after spawning, the group stays owned and the scratch is retained.
 */
export async function runReplayGuardFaultProof({
  root,
  keepScratch = false,
  log = () => {},
  proof = FAULT_PROOF,
  runAssertion = runNamedReplayAssertion,
  runOptions = {},
}) {
  const committedPath = join(root, "index.ts");
  const original = readFileSync(committedPath, "utf8");
  // Dynamically captured baseline: the candidate's own bytes, recorded for
  // provenance and restoration. It is never compared with a committed hash, so
  // an unrelated edit cannot fail the proof; only behavior and mutation
  // applicability can.
  const baselineSha256 = sha256(original);
  const mutate = proof.mutate ?? REPLAY_GUARD_MUTATORS[proof.guard];
  if (!mutate && !proof.fixtureFaultEnv) throw new Error(`G03 replay fault proof has no mutator for guard ${proof.guard}`);

  // Validate the declared fault against the captured source before a scratch
  // tree or any nested run exists: a missing or ambiguous target, or a fault
  // that changes nothing, fails as its own diagnostic with no side effects.
  let mutant = null;
  let mutantSha256 = null;
  if (mutate) {
    mutant = mutate(original);
    mutantSha256 = sha256(mutant);
    if (mutantSha256 === baselineSha256) {
      throw new Error(`G03 replay fault proof mutation produced no source change for ${proof.guard}`);
    }
  }

  const scratch = createReplayScratchTree(root);
  // Hold the captured bytes, not a re-read that a concurrent writer could have
  // changed between capture and copy.
  writeFileSync(join(scratch, "index.ts"), original);
  log(`G03 replay fault proof scratch: ${scratch} (created at proof start)`);
  const receipts = [];
  const ownedGroupsAtCreation = new Set();
  let startedRuns = 0;
  let pendingError = null;
  const captureOwned = (group) => { if (Number.isInteger(group) && group > 0) ownedGroupsAtCreation.add(group); };
  const runPhase = async () => {
    startedRuns += 1;
    const phaseEnv = proof.fixtureFaultEnv
      ? {
          ...process.env,
          ...Object.fromEntries(Object.keys(proof.fixtureFaultEnv).map((key) => [key, ""])),
          ...(startedRuns === 2 ? proof.fixtureFaultEnv : {}),
        }
      : undefined;
    return runAssertion({
      scratch, testFile: proof.testFile, testName: proof.testName,
      ...runOptions, ...(phaseEnv ? { env: phaseEnv } : {}), onOwned: captureOwned,
    });
  };
  try {
    const { testFile, testName, redAssertionMessage } = proof;

    // 2. GREEN on the pristine copy.
    const green = await runPhase();
    receipts.push(green);
    assertAssertionGreen(green, "pristine copy");

    // 3. MUTATE the scratch implementation or activate the declared fixture-only
    // fault. The mutant was validated against the captured source before the
    // scratch existed, so writing it cannot introduce an unvalidated change.
    if (mutant) {
      writeFileSync(join(scratch, "index.ts"), mutant);
      log(`G03 replay fault proof ${proof.guard} mutant sha256=${mutantSha256}`);
    } else {
      log(`G03 replay fault proof ${proof.guard} fixture fault env: ${JSON.stringify(proof.fixtureFaultEnv)}`);
    }

    // 4. RED against the mutant.
    const red = await runPhase();
    receipts.push(red);
    assertAssertionRed(red, redAssertionMessage);
    log(`G03 replay fault proof RED: ${redAssertionMessage}`);

    // 5. RESTORE and verify against the captured baseline bytes.
    if (mutant) writeFileSync(join(scratch, "index.ts"), original);
    const restoredHash = sha256(readFileSync(join(scratch, "index.ts"), "utf8"));
    if (restoredHash !== baselineSha256) {
      throw new Error(`G03 replay fault proof restore hash mismatch: ${restoredHash} != ${baselineSha256}`);
    }
    const restoredGreen = await runPhase();
    receipts.push(restoredGreen);
    assertAssertionGreen(restoredGreen, "restored copy");

    // Source integrity is separate from source approval: the committed file
    // must still hold the exact bytes this proof captured and tested.
    const committedHashAfter = sha256(readFileSync(committedPath, "utf8"));
    if (committedHashAfter !== baselineSha256) {
      throw new Error(`G03 replay fault proof modified the committed index.ts during the run: ${committedHashAfter} != ${baselineSha256}`);
    }

    return {
      guard: proof.guard,
      testFile,
      testName,
      baselineSha256,
      ...(mutantSha256 ? { mutantSha256 } : { faultInjection: "fixture-env" }),
      restoredSha256: restoredHash,
      redAssertionMessage,
      scratch,
      // A kept scratch is retained by the caller; the receipt must say so.
      scratchRetained: keepScratch,
      ownedGroups: [...ownedGroupsAtCreation],
      phases: {
        copy: "ok",
        green: green.status,
        red: red.status,
        restoredGreen: restoredGreen.status,
      },
    };
  } catch (error) {
    pendingError = error;
    pendingError.scratch = scratch;
    pendingError.scratchRetained = false;
    throw error;
  } finally {
    const lifecycle = finalizeScratchLifecycle({ scratch, keepScratch, receipts, ownedGroupsAtCreation, startedRuns, pendingError });
    if (pendingError) {
      pendingError.scratch = scratch;
      pendingError.scratchRetained = lifecycle.retained;
      pendingError.ownedGroups = lifecycle.ownedGroups;
      if (lifecycle.verified === false) pendingError.verified = false;
    }
    if (lifecycle.throwError) throw lifecycle.throwError;
  }
}
