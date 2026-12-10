import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const MAX_MESSAGES = 32;
const MAX_BLOCKS = 32;
const MAX_SOURCE_UNITS = 16_000;
const MAX_HISTORY_BYTES = 6_000;

type RouteMessage = ModelRouteRequest["messages"][number];

/** Exact identities supplied by the host lifecycle owner, never copied text. */
export interface SettledClassifierExchange {
  readonly user: object;
  readonly assistant: object;
}

export interface ClassifierHistory {
  readonly user: string;
  readonly assistant: string;
}

/**
 * Read only the bounded tail of an already authorized routing-time projection.
 * The caller owns consent/configuration, session/branch identity, settlement,
 * cancellation and the deadline. Missing evidence is not permission to search
 * raw session entries. No history is retained here.
 */
export function captureClassifierHistory(
  messages: readonly RouteMessage[],
  current: object,
  settled: SettledClassifierExchange,
): ClassifierHistory | undefined {
  const end = messages.length - 1;
  const latest = messages[end];
  const assistant = messages[end - 1];
  if (latest !== current || latest?.role !== "user" || assistant !== settled.assistant || assistant?.role !== "assistant") return undefined;
  let blocks = 0;
  const start = Math.max(0, messages.length - MAX_MESSAGES);
  for (let index = end - 1; index >= start; index--) {
    const message = messages[index]!;
    if (typeof message.content === "string") blocks++;
    else if (Array.isArray(message.content)) blocks += message.content.length;
    else return undefined;
    if (blocks > MAX_BLOCKS) return undefined;
    if (message.role === "user") {
      if (message !== settled.user) return undefined;
      return buildHistory(message.content, assistant.content);
    }
    if (message.role !== "assistant" && message.role !== "toolResult") return undefined;
  }
  return undefined;
}

function ordinaryText(content: unknown, allowThinking: boolean): string | undefined {
  if (typeof content === "string") return content.length <= MAX_SOURCE_UNITS ? content : undefined;
  if (!Array.isArray(content) || content.length > MAX_BLOCKS) return undefined;
  let text = "";
  for (const block of content) {
    if (allowThinking && block?.type === "thinking") continue;
    if (block?.type !== "text" || typeof block.text !== "string") return undefined;
    if (text.length + block.text.length > MAX_SOURCE_UNITS) return undefined;
    text += block.text;
  }
  return text;
}

function buildHistory(userContent: unknown, assistantContent: unknown): ClassifierHistory | undefined {
  const user = ordinaryText(userContent, false);
  const assistant = ordinaryText(assistantContent, true);
  if (!user || !assistant || user.length + assistant.length > MAX_SOURCE_UNITS) return undefined;
  const history = { user, assistant };
  return Buffer.byteLength(JSON.stringify(history), "utf8") <= MAX_HISTORY_BYTES ? history : undefined;
}
