const MAX_MESSAGES = 32;
const MAX_BLOCKS = 32;
const MAX_SOURCE_UNITS = 16_000;
const MAX_HISTORY_BYTES = 6_000;

/** Structural input supplied by the host; no host package or transcript access. */
export interface ContextMessage {
  readonly role: string;
  readonly content: unknown;
}

interface ClassifierExchange {
  readonly user: string;
  readonly assistant: string;
}

/** A bounded, oldest-to-newest sequence of prior settled exchanges. */
export interface ClassifierHistory extends ClassifierExchange {
  readonly exchanges?: readonly ClassifierExchange[];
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
  current: unknown,
  settled: SettledClassifierExchange | readonly SettledClassifierExchange[],
): ClassifierHistory | undefined {
  const result = inspectClassifierHistory(messages, current, settled);
  return "history" in result ? result.history : undefined;
}

/** Same bounded capture, with a content-free omission reason for the host. */
export function inspectClassifierHistory(
  messages: readonly ContextMessage[],
  current: unknown,
  settled: SettledClassifierExchange | readonly SettledClassifierExchange[],
): HistoryCapture {
  const latest = messages.at(-1);
  if (latest !== current || latest?.role !== "user") return { reason: "current_mismatch" };
  const expected = Array.isArray(settled) ? settled : [settled];
  if (expected.length < 1 || expected.length > 10) return { reason: "user_missing" };
  return buildHistory(messages, expected, blockCount(latest.content));
}

/** Capture only independently settled prior exchanges from already-proved message refs. */
export function inspectSettledClassifierHistory(
  messages: readonly ContextMessage[],
  settled: readonly SettledClassifierExchange[],
): HistoryCapture {
  if (settled.length < 1 || settled.length > 10) return { reason: "user_missing" };
  return buildHistory(messages, settled, 0, true);
}

function buildHistory(messages: readonly ContextMessage[], expected: readonly SettledClassifierExchange[], blocks: number, priorOnly = false): HistoryCapture {
  const result = collectExchanges(messages, expected, blocks, priorOnly);
  if ("reason" in result) return result;
  const exchanges = result.exchanges.reverse();
  const latestExchange = exchanges.at(-1);
  if (!latestExchange) return { reason: "user_missing" };
  const history: ClassifierHistory = exchanges.length === 1 ? latestExchange : { ...latestExchange, exchanges };
  return Buffer.byteLength(JSON.stringify(history), "utf8") <= MAX_HISTORY_BYTES ? { history } : { reason: "serialized_limit" };
}

function collectExchanges(
  messages: readonly ContextMessage[],
  expected: readonly SettledClassifierExchange[],
  blocks: number,
  priorOnly = false,
): { exchanges: ClassifierExchange[] } | { reason: HistoryOmission } {
  if (blocks > MAX_BLOCKS) return { reason: "block_limit" };
  const exchanges: ClassifierExchange[] = [];
  let sourceUnits = 0;
  let cursor = messages.length - (priorOnly ? 1 : 2);
  for (const proof of [...expected].reverse()) {
    const found = captureExchange(messages, cursor, proof, blocks, sourceUnits);
    if ("reason" in found) return found;
    cursor = found.cursor;
    blocks = found.blocks;
    sourceUnits = found.sourceUnits;
    exchanges.push(found.exchange);
  }
  return { exchanges };
}

function captureExchange(
  messages: readonly ContextMessage[],
  cursor: number,
  proof: SettledClassifierExchange,
  blocks: number,
  sourceUnits: number,
): { exchange: ClassifierExchange; cursor: number; blocks: number; sourceUnits: number } | { reason: HistoryOmission } {
  if (cursor < Math.max(0, messages.length - MAX_MESSAGES)) return { reason: "tail_limit" };
  const assistant = messages[cursor];
  if (assistant?.role !== "assistant" || assistant !== proof.assistant) return { reason: "assistant_mismatch" };
  blocks += blockCount(assistant.content);
  if (blocks > MAX_BLOCKS) return { reason: "block_limit" };
  const found = findPriorUser(messages, cursor - 1, proof.user, blocks);
  if ("reason" in found) return found;
  const text = buildExchange(found.user.content, assistant.content, MAX_SOURCE_UNITS - sourceUnits);
  if ("reason" in text) return text;
  return { exchange: text.exchange, cursor: found.cursor, blocks: found.blocks, sourceUnits: sourceUnits + text.sourceUnits };
}

function findPriorUser(
  messages: readonly ContextMessage[],
  cursor: number,
  expected: unknown,
  blocks: number,
): { user: ContextMessage; cursor: number; blocks: number } | { reason: HistoryOmission } {
  const start = Math.max(0, messages.length - MAX_MESSAGES);
  while (cursor >= start) {
    const message = messages[cursor]!;
    blocks += blockCount(message.content);
    if (blocks > MAX_BLOCKS) return { reason: "block_limit" };
    if (message.role === "user") {
      if (message !== expected) return { reason: "user_mismatch" };
      return { user: message, cursor: cursor - 1, blocks };
    }
    if (!isIntermediate(message.role)) return { reason: "projection_boundary" };
    cursor--;
  }
  return { reason: messages.length - MAX_MESSAGES > 0 ? "tail_limit" : "user_missing" };
}

function blockCount(content: unknown): number {
  if (typeof content === "string") return 1;
  return Array.isArray(content) ? content.length : MAX_BLOCKS + 1;
}

function isIntermediate(role: ContextMessage["role"]): boolean {
  return role === "assistant" || role === "toolResult";
}

function ordinaryText(content: unknown, allowThinking: boolean, remaining: number): string | undefined {
  if (typeof content === "string") return content.length <= remaining ? content : undefined;
  if (!Array.isArray(content) || content.length > MAX_BLOCKS) return undefined;
  let text = "";
  for (const block of content) {
    if (allowThinking && block?.type === "thinking") continue;
    if (!isTextBlock(block)) return undefined;
    if (text.length + block.text.length > remaining) return undefined;
    text += block.text;
  }
  return text;
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return typeof block === "object" && block !== null && "type" in block && block.type === "text"
    && "text" in block && typeof block.text === "string";
}

function buildExchange(userContent: unknown, assistantContent: unknown, remaining: number): { exchange: ClassifierExchange; sourceUnits: number } | { reason: "text_unavailable_or_limit" } {
  const user = ordinaryText(userContent, false, remaining);
  if (!user) return { reason: "text_unavailable_or_limit" };
  const assistant = ordinaryText(assistantContent, true, remaining - user.length);
  if (!assistant) return { reason: "text_unavailable_or_limit" };
  return {
    exchange: { user: redactHistory(user), assistant: redactHistory(assistant) },
    sourceUnits: user.length + assistant.length,
  };
}

/** Best-effort removal of fenced code and recognizable credential assignments. */
function redactHistory(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/gu, "[code omitted]")
    .replace(/\b(?:api[_-]?key|password|access[_-]?token|secret)\s*[:=]\s*["']?[^\s"']+/giu, "[credential omitted]")
    .replace(/\bBearer\s+[^\s"']+/giu, "[credential omitted]");
}
