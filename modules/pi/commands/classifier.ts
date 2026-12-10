import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import { CLASSIFIER_BACKEND_IDS } from "../../../classifier-backends.ts";
import { classifierConfigErrors } from "../../../config.ts";
import { resolveTypeSafeApiKey } from "../../../typesafe-classifier.ts";
import { buildClassifierTestReport } from "../../../ui/classifier-test-report.ts";
import {
  classifierEnablementFor,
  clearBifrostWidgets,
  log,
  syncBifrostModeStatus,
  uiBusy,
  uiDone,
  uiResult,
} from "./host-ops.ts";

// Pi adapter for the /bifrost classifier surface. handleClassifierTest is a
// self-contained host handler: enablement, config gate, credential
// resolution, classification and UI effects. The pure report builder lives in
// ui/classifier-test-report.ts (re-exported from commands.ts for
// compatibility). The choose flow stays with the init/bootstrap persistence
// owner until #235.

export async function handleClassifierTest(
  ctx: ExtensionContext,
  state: BifrostState,
): Promise<void> {
  const classifier = state.config.classifier;
  const enablement = classifierEnablementFor(state, ctx);
  if (enablement.runtimeStateIssue) {
    log(
      ctx,
      "Classifier is paused because runtime state is invalid. Repair .pi/bifrost-state.json: it must be a JSON object, and enabled and classifierEnabled must be booleans if present. Then run /bifrost reload.",
      "error",
    );
    return;
  }
  if (!enablement.enabled) {
    log(ctx, "Classifier is disabled; run /bifrost classifier on first", "warning");
    return;
  }
  const effective = state.effectiveClassifierBackend(state.config, ctx);
  const errors = classifierConfigErrors(state.config, effective.backend, true);
  if (errors.length > 0) {
    log(ctx, `Classifier test blocked by configuration errors: ${errors.join(" ")}`, "error");
    return;
  }
  const before = state.classifierMetricsStore.snapshot();
  clearBifrostWidgets(ctx);
  uiBusy(ctx, "Testing classifier backend...");
  const prompt = `Assess this small bounded request for tier selection. Verification nonce ${Date.now()}.`;
  let result;
  try {
    result = await state.classifyForSession(ctx, prompt, ctx.signal);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  const after = state.classifierMetricsStore.snapshot();
  const credential =
    effective.backend === CLASSIFIER_BACKEND_IDS.typesafe
      ? resolveTypeSafeApiKey().source
      : undefined;
  await uiResult(
    ctx,
    "Classifier test",
    buildClassifierTestReport({
      classifier,
      result,
      before,
      after,
      credential,
      effectiveBackend: effective,
    }),
  );
}
