import { classifyCompiled, compileRule, type CompiledRule, type RouteRule } from "./compiled.ts";
import { reportRuleIssue, verifyRulePatterns } from "./safety.ts";

export { classifyCompiled, type CompiledRule, type RouteRule };

const MAX_RULES = 256;
const MAX_PATTERN_CHARS = 4096;
const MAX_TARGET_CHARS = 512;

/** Host limits use JavaScript string length (UTF-16 code units). Reject the whole policy on overflow. */
export function rulePolicyLimitIssue(rules: readonly RouteRule[]): string | undefined {
  if (rules.length > MAX_RULES) return `Rule policy has ${rules.length} rules; limit is 256. All regex rules disabled. Reduce the policy and reload.`;
  for (const [index, rule] of rules.entries()) {
    const issue = ruleLengthIssue(rule);
    if (issue !== undefined) return `Rule ${index + 1}: ${issue}`;
  }
  return undefined;
}

function ruleLengthIssue(rule: RouteRule | null | undefined): string | undefined {
  if (typeof rule?.pattern === "string" && rule.pattern.length > MAX_PATTERN_CHARS) {
    return "Pattern exceeds 4096 UTF-16 code units. All regex rules disabled. Shorten the pattern and reload.";
  }
  if (typeof rule?.model === "string" && rule.model.length > MAX_TARGET_CHARS) {
    return "Target exceeds 512 UTF-16 code units. All regex rules disabled. Shorten the target and reload.";
  }
  return undefined;
}

function reportInvalidRules(indices: number[], reason: string, report: (message: string) => void): void {
  if (indices.length === 0) return;
  report(`${indices.length} rule(s) skipped: ${reason} (first at rule ${indices[0]}). Fix the rule and reload. Routing uses remaining rules, classifier or default tier.`);
}

function invalidTarget(rule: RouteRule | null | undefined): boolean {
  return typeof rule?.model !== "string" || rule.model.trim().length === 0;
}

/** @deprecated Production uses compileRules + classifyCompiled. Verification is per call. */
export function classify(text: string, rules: readonly RouteRule[]): string | undefined {
  return classifyCompiled(text, compileRules(rules));
}

/** Compile and verify one effective host policy; invalid and unverifiable rules are dropped. */
export function compileRules(rules: readonly RouteRule[], report = reportRuleIssue): CompiledRule[] {
  const limitIssue = rulePolicyLimitIssue(rules);
  if (limitIssue !== undefined) {
    report(limitIssue);
    return [];
  }
  const compiled = compileRuleData(rules, report);
  const accepted = verifyRulePatterns(compiled.map((rule) => rule.pattern), report, compiled.map(rule => rule.position));
  return compiled.filter((rule) => accepted.has(rule.pattern))
    .map(({ re, model }) => ({ re, model }));
}

function compileRuleData(rules: readonly RouteRule[], report: (message: string) => void): Array<CompiledRule & { pattern: string; position: number }> {
  const compiled: Array<CompiledRule & { pattern: string; position: number }> = [];
  const targets: number[] = [];
  const patterns: number[] = [];
  for (const [index, rule] of rules.entries()) {
    try {
      compiled.push({ ...compileRule(rule), pattern: rule.pattern, position: index + 1 });
    } catch {
      (invalidTarget(rule) ? targets : patterns).push(index + 1);
    }
  }
  reportInvalidRules(targets, "Invalid target; use a nonempty tier or model string", report);
  reportInvalidRules(patterns, "Invalid regex pattern", report);
  return compiled;
}
