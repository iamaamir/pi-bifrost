import { createPipelineFromCompiledRules, type ClassificationPipeline, type PipelineDeps } from "./classification-pipeline.ts";
import { compileRules, rulePolicyLimitIssue } from "./modules/rules/rules.ts";

export * from "./classification-pipeline.ts";

/** Host and legacy callers always prepare a verified policy. */
export function createPipeline<MClassifier extends { readonly id: string } = { readonly id: string }, DirectContext = never>(
  deps: PipelineDeps<MClassifier, DirectContext>,
  report?: (message: string) => void,
): ClassificationPipeline<DirectContext> {
  const compiled = compileRules(deps.regexRules, report);
  return createPipelineFromCompiledRules(rulePolicyLimitIssue(deps.regexRules) !== undefined ? { ...deps, regexRules: [] } : deps, compiled);
}
