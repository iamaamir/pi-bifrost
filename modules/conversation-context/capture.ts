const MAX_MESSAGES = 32;
const MAX_BLOCKS = 32;
const MAX_SOURCE_UNITS = 16_000;
const MAX_HISTORY_BYTES = 6_000;

/** Structural input supplied by the host; no host package or transcript access. */
export interface ContextMessage {
  readonly role: string;
  readonly content: unknown;
}

export interface ClassifierHistory {
  readonly user: string;
  readonly assistant: string;
}

type HistoryOmission = "current_mismatch" | "assistant_mismatch" | "user_mismatch" | "projection_boundary" | "user_missing" | "tail_limit" | "block_limit" | "text_unavailable_or_limit" | "serialized_limit";
type HistoryCapture = { readonly history: ClassifierHistory } | { readonly reason: HistoryOmission };

/** Exact identities supplied by the host lifecycle owner, never copied text. */
export interface SettledClassifierExchange {
  readonly user: object;
  readonly assistant: object;
}

/**
 * Read only the bounded tail of an already authorized routing-time projection.
 * The caller owns consent/configuration, session/branch identity, settlement,
 * cancellation and the deadline. Missing evidence is not permission to search
 * raw session entries. No history is retained here.
 */
export function captureClassifierHistory(
  messages: readonly ContextMessage[],
  current: object,
  settled: SettledClassifierExchange,
): ClassifierHistory | undefined {
  const result = inspectClassifierHistory(messages, current, settled);
  return "history" in result ? result.history : undefined;
}

/** Same bounded capture, with a content-free omission reason for the host. */
export function inspectClassifierHistory(
  messages: readonly ContextMessage[],
  current: object,
  settled: SettledClassifierExchange,
): HistoryCapture {
  const end = messages.length - 1;
  const latest = messages[end];
  const assistant = messages[end - 1];
  if (latest !== current || latest.role !== "user") return { reason: "current_mismatch" };
  if (assistant?.role !== "assistant" || assistant !== settled.assistant) return { reason: "assistant_mismatch" };
  const user = findWitnessedUser(messages, end, settled.user);
  return typeof user === "string" ? { reason: user } : buildHistory(user.content, assistant.content);
}

function blockCount(content: unknown): number {
  if (typeof content === "string") return 1;
  return Array.isArray(content) ? content.length : MAX_BLOCKS + 1;
}

function findWitnessedUser(messages: readonly ContextMessage[], end: number, expected: object): ContextMessage | HistoryOmission {
  let blocks = 0;
  const start = Math.max(0, messages.length - MAX_MESSAGES);
  for (let index = end - 1; index >= start; index--) {
    const message = messages[index];
    if (message === undefined) return "projection_boundary";
    blocks += blockCount(message.content);
    if (blocks > MAX_BLOCKS) return "block_limit";
    if (message.role === "user") return message === expected ? message : "user_mismatch";
    if (!isIntermediate(message.role)) return "projection_boundary";
  }
  return start > 0 ? "tail_limit" : "user_missing";
}

function isIntermediate(role: ContextMessage["role"]): boolean {
  return role === "assistant" || role === "toolResult";
}

function ordinaryText(content: unknown, allowThinking: boolean, remaining: number): string | undefined {
  if (typeof content === "string") return content.length <= remaining ? content : undefined;
  if (!Array.isArray(content) || content.length > MAX_BLOCKS) return undefined;
  let text = "";
  for (const block of content as readonly unknown[]) {
    if (allowThinking && isThinkingBlock(block)) continue;
    if (!isTextBlock(block)) return undefined;
    if (text.length + block.text.length > remaining) return undefined;
    text += block.text;
  }
  return text;
}

function isThinkingBlock(block: unknown): boolean {
  return typeof block === "object" && block !== null && "type" in block && block.type === "thinking";
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return typeof block === "object" && block !== null && "type" in block && block.type === "text"
    && "text" in block && typeof block.text === "string";
}

function buildHistory(userContent: unknown, assistantContent: unknown): HistoryCapture {
  const user = ordinaryText(userContent, false, MAX_SOURCE_UNITS);
  if (user === undefined || user.length === 0) return { reason: "text_unavailable_or_limit" };
  const assistant = ordinaryText(assistantContent, true, MAX_SOURCE_UNITS - user.length);
  if (assistant === undefined || assistant.length === 0) return { reason: "text_unavailable_or_limit" };
  const history = { user: redactHistory(user), assistant: redactHistory(assistant) };
  return Buffer.byteLength(JSON.stringify(history), "utf8") <= MAX_HISTORY_BYTES ? { history } : { reason: "serialized_limit" };
}

/** Best-effort removal of fenced code and recognizable credential assignments. */
function redactHistory(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/gu, "[code omitted]")
    .replace(/\b(?:api[_-]?key|password|access[_-]?token|secret)\s*[:=]\s*["']?[^\s"']+/giu, "[credential omitted]")
    .replace(/\bBearer\s+[^\s"']+/giu, "[credential omitted]");
}
