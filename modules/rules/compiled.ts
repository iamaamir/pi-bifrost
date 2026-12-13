/** A case-insensitive route rule supplied by the caller. */
export interface RouteRule {
  pattern: string;
  model: string;
}

/** A route rule with its pattern compiled once. */
export interface CompiledRule {
  readonly re: RegExp;
  readonly model: string;
}

/** Validate data and syntax, not regex execution safety. */
export function compileRule(rule: RouteRule): CompiledRule;
export function compileRule(rule: RouteRule | null | undefined): CompiledRule {
  if (rule == null || typeof rule.pattern !== "string" || typeof rule.model !== "string" || rule.model.trim().length === 0) {
    throw new Error("A route rule requires a pattern string and a nonempty model string.");
  }
  return { re: new RegExp(rule.pattern, "i"), model: rule.model };
}

/** Match against precompiled rules — no per-call regex construction. */
export function classifyCompiled(text: string, rules: readonly CompiledRule[]): string | undefined {
  for (const rule of rules) {
    if (rule.re.test(text)) return rule.model;
  }
  return undefined;
}
