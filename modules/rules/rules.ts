import { classifyCompiled, compileRule, type CompiledRule, type RouteRule } from "./compiled.ts";
import { verifyRulePatterns } from "./safety.ts";

export { classifyCompiled, type CompiledRule, type RouteRule };

const MAX_RULES = 256;
const MAX_PATTERN_CHARS = 4096;
const MAX_TARGET_CHARS = 512;

/** Host limits use JavaScript string length (UTF-16 code units). Reject the whole policy on overflow. */
export function rulePolicyLimitIssue(rules: readonly RouteRule[]): string | undefined {
  if (rules.length > MAX_RULES) return "Rule policy exceeds 256 rules.";
  for (const rule of rules) {
    const issue = ruleLengthIssue(rule);
    if (issue) return issue;
  }
  return undefined;
}

function ruleLengthIssue(rule: RouteRule): string | undefined {
  if (typeof rule?.pattern === "string" && rule.pattern.length > MAX_PATTERN_CHARS) {
    return "Rule policy exceeds 4096 characters per pattern.";
  }
  if (typeof rule?.model === "string" && rule.model.length > MAX_TARGET_CHARS) {
    return "Rule policy exceeds 512 characters per target.";
  }
  return undefined;
}

function reportInvalidRule(rule: RouteRule, err: unknown): void {
  const pattern = typeof rule?.pattern === "string" ? rule.pattern.slice(0, 128) : "";
  const message = err instanceof Error ? err.message.slice(0, 256) : "invalid rule";
  console.error(`[bifrost] invalid regex "${pattern}": ${message}`);
}

/** @deprecated Production uses compileRules + classifyCompiled. Verification is per call. */
export function classify(text: string, rules: readonly RouteRule[]): string | undefined {
  return classifyCompiled(text, compileRules(rules));
}

/** Compile and verify one effective host policy; invalid and unverifiable rules are dropped. */
export function compileRules(rules: readonly RouteRule[]): CompiledRule[] {
  const limitIssue = rulePolicyLimitIssue(rules);
  if (limitIssue) {
    console.error(`[bifrost] rejecting rule policy: ${limitIssue}`);
    return [];
  }
  const compiled: Array<CompiledRule & { pattern: string }> = [];
  for (const rule of rules) {
    try {
      compiled.push({ ...compileRule(rule), pattern: rule.pattern });
    } catch (err) {
      reportInvalidRule(rule, err);
    }
  }
  const accepted = verifyRulePatterns(compiled.map((rule) => rule.pattern));
  return compiled.filter((rule) => accepted.has(rule.pattern))
    .map(({ re, model }) => ({ re, model }));
}
