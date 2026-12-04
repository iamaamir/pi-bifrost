// Test-only command exercises the production tool in Pi's TUI context.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createBifrostConfigTool, type ConfigAgentCheckResult } from "../../config-agent.ts";
import { reportText } from "../../config-agent-report.ts";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("approval-case", {
    description: "Exercise configuration apply without provider generation",
    handler: async (args, ctx) => {
      let reloads = 0;
      const tool = createBifrostConfigTool({
        extensionDir: fileURLToPath(new URL("../../", import.meta.url)),
        render: reportText,
        reload: () => { reloads++; return true; },
      });
      const toolContext: ExtensionToolContext = {
        ...ctx, tools: [], executeTool: async () => { throw new Error("Nested tools are not part of this fixture"); },
      };
      const patch = { description: "requested change" };
      const checked = await tool.execute("check", { operation: "check", patch }, undefined, undefined, toolContext);
      const details = checked.details as ConfigAgentCheckResult;
      if (details.status !== "ok" || !details.guards || !details.proposalDigest) throw new Error(reportText(details));
      const configPath = join(ctx.cwd, ".pi/bifrost.json");
      if (args.trim() === "stale") {
        const source = JSON.parse(readFileSync(configPath, "utf8"));
        writeFileSync(configPath, `${JSON.stringify({ ...source, description: "external edit" }, null, 2)}\n`);
      }
      const applied = await tool.execute("apply", {
        operation: "apply", patch,
        proposalDigest: details.proposalDigest,
        sourceDigest: details.guards.sourceDigest ?? "absent",
        effectiveDigest: details.guards.effectiveDigest,
        catalogDigest: details.guards.catalogDigest,
        ...(details.guards.classifierRuntimeDigest ? { classifierRuntimeDigest: details.guards.classifierRuntimeDigest } : {}),
      }, undefined, undefined, toolContext);
      writeFileSync(join(ctx.cwd, "approval-result.json"), JSON.stringify({ result: applied.details, reloads }));
      const label = args.trim() === "recovery" ? "Config recovery" : "Config apply";
      ctx.ui.notify(`${label}: ${applied.details.status}`, applied.details.status === "ok" ? "info" : "warning");
    },
  });
}
