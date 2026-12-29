import { createHash } from "node:crypto";
import type { ContextMessage } from "../conversation-context/capture.ts";

type Entry = { readonly type: string; readonly id: string; readonly parentId: string | null; readonly message?: object };
type ProjectedEntry = { readonly sourceEntry: Entry; readonly messages: readonly object[] };
type PhysicalMessageProof = { readonly id: string; readonly parentId: string | null; readonly role: "user" | "assistant"; readonly message: WeakRef<object>; readonly digest: string }
  | { readonly id: string; readonly parentId: string | null; readonly role: "toolResult"; readonly message: WeakRef<object> };
export type PhysicalMessage = PhysicalMessageProof;

function textUnits(content: unknown): number | undefined {
  if (!Array.isArray(content) || content.length > 32) return undefined;
  let units = 0;
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") return undefined;
    if ((units += block.text.length) > 16_000) return undefined;
  }
  return units;
}

function contentUnits(message: ContextMessage): number | undefined {
  const content = message.content;
  if (typeof content === "string") return content.length <= 16_000 ? content.length : undefined;
  return textUnits(content);
}

function contentDigest(message: ContextMessage): string | undefined {
  if (contentUnits(message) === undefined) return undefined;
  const hash = createHash("sha256");
  const add = (value: string) => hash.update(String(value.length)).update(":").update(value);
  if (typeof message.content === "string") { add("string"); add(message.content); }
  else for (const block of message.content as { type: string; text: string }[]) {
    add(block.type);
    add(block.text);
  }
  return hash.digest("hex");
}

function validEntry(projected: ProjectedEntry, expectedId: string | null, contextMessage: object | undefined,
  llmMessage: object | undefined, getEntry: (id: string) => { type?: string; id?: string; parentId?: string | null; message?: object } | undefined): boolean {
  const entry = projected.sourceEntry;
  return entry.type === "message" && entry.id.length <= 256 && (entry.parentId === null || entry.parentId.length <= 256)
    && entry.id === expectedId && projected.messages.length === 1 && getEntry(entry.id) === entry
    && entry.message === projected.messages[0] && contextMessage === entry.message && llmMessage === entry.message;
}

type PhysicalBudget = { blocks: number; units: number };

function physicalContent(message: ContextMessage, budget: PhysicalBudget): boolean {
  const content = message.content;
  budget.blocks += typeof content === "string" ? 1 : Array.isArray(content) ? content.length : 33;
  if (budget.blocks > 32) return false;
  if (message.role === "toolResult") return true;
  const length = contentUnits(message);
  if (length === undefined) return false;
  budget.units += length;
  return budget.units <= 16_000;
}

function projectPhysicalMessage(
  projected: ProjectedEntry, expectedId: string | null, contextMessage: object | undefined,
  llmMessage: object | undefined, getEntry: Parameters<typeof validEntry>[4], budget: PhysicalBudget,
): PhysicalMessage | undefined {
  const entry = projected.sourceEntry;
  if (!validEntry(projected, expectedId, contextMessage, llmMessage, getEntry)) return undefined;
  const message = entry.message as ContextMessage;
  if (!physicalContent(message, budget)) return undefined;
  const base = { id: entry.id, parentId: entry.parentId, message: new WeakRef(message) };
  if (message.role === "toolResult") return { ...base, role: "toolResult" };
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  const digest = contentDigest(message);
  if (!digest) return undefined;
  return { ...base, role: message.role, digest };
}

export function verifyPhysicalMessages(
  proofs: readonly PhysicalMessage[],
  getEntry: (id: string) => { type?: string; parentId?: string | null; message?: object } | undefined,
): ContextMessage[] | undefined {
  const messages: ContextMessage[] = [];
  const budget = { blocks: 0, units: 0 };
  for (const proof of proofs) {
    const message = proof.message.deref() as ContextMessage | undefined;
    const entry = getEntry(proof.id);
    if (!message || entry?.type !== "message" || entry.parentId !== proof.parentId || entry.message !== message
      || message.role !== proof.role || !physicalContent(message, budget)) return undefined;
    if (proof.role !== "toolResult" && contentDigest(message) !== proof.digest) return undefined;
    messages.push(message);
  }
  return messages;
}

export type PhysicalWitnessView = {
  readonly leaf: string;
  readonly settled: boolean;
  readonly messages: readonly PhysicalMessage[];
};

export function selectSettledPhysicalWitnesses<T extends PhysicalWitnessView>(
  all: readonly T[], maximum: number, leaf: string | null, current: (witness: T) => boolean,
): T[] {
  const selected: T[] = [];
  let expectedLeaf: string | null = leaf;
  let count = 0;
  for (const witness of all.slice(-maximum).reverse()) {
    if (!witness.settled || !current(witness) || witness.leaf !== expectedLeaf || count + witness.messages.length > 32) break;
    selected.unshift(witness);
    count += witness.messages.length;
    expectedLeaf = witness.messages[0]?.parentId ?? null;
  }
  return selected;
}

export function collectPhysicalMessages(
  entries: readonly ProjectedEntry[], contextMessages: readonly object[], llmMessages: readonly object[],
  leaf: string, getEntry: (id: string) => { type?: string; id?: string; parentId?: string | null; message?: object } | undefined,
): PhysicalMessage[] | undefined {
  const messages: PhysicalMessage[] = [];
  const budget = { blocks: 0, units: 0 };
  let mi = contextMessages.length - 1;
  let li = llmMessages.length - 1;
  let expectedId: string | null = leaf;
  for (let i = entries.length - 1; i >= 0 && messages.length < 32; i--) {
    const projected = entries[i]!;
    const message = projectPhysicalMessage(projected, expectedId, contextMessages[mi--], llmMessages[li--], getEntry, budget);
    if (!message) return undefined;
    messages.unshift(message);
    expectedId = message.parentId;
    if (message.role === "user") break;
  }
  return messages;
}
