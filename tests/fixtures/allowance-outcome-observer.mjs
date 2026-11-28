import { join } from "node:path";
import { writeFileSync } from "node:fs";

export function writeOutcomeObserver(work) {
  const extension = join(work, "allowance-outcome-observer.mjs");
  const output = join(work, "allowance-outcome-observer.json");
  writeFileSync(extension, `import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
export default function(pi) {
  pi.on("session_shutdown", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const messages = branch.filter((entry) => entry.type === "message");
    const users = messages.filter((entry) => entry.message.role === "user").map((entry) => {
      const content = entry.message.content;
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((part) => part.type === "text").map((part) => part.text).join("") : "";
      return { id: entry.id, digest: createHash("sha256").update(text).digest("hex") };
    });
    const assistants = messages.filter((entry) => entry.message.role === "assistant").map((entry) => ({
      id: entry.id, parentId: entry.parentId, provider: entry.message.provider, model: entry.message.model,
      stopReason: entry.message.stopReason,
      contentLength: Array.isArray(entry.message.content) ? entry.message.content.length : -1,
    }));
    const contextEdits = branch.filter((entry) => entry.type === "context_edit").map((entry) => ({
      targetId: entry.targetId, isNull: entry.replacement === null,
    }));
    const entries = branch.map((entry) => ({ type: entry.type, id: entry.id, parentId: entry.parentId, targetId: entry.targetId }));
    writeFileSync(${JSON.stringify(output)}, JSON.stringify({ userCount: users.length, users, assistants, contextEdits, entries }));
  });
}`);
  return { extension, output };
}
