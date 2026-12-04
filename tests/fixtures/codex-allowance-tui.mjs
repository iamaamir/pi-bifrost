import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareCodexAllowanceHost } from "./codex-allowance-host.mjs";

const [workspace, origin] = process.argv.slice(2);
assert.ok(workspace && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
const host = prepareCodexAllowanceHost(workspace, origin);
const source = `
import bifrost from ${JSON.stringify(pathToFileURL(host).href)};
import { codexAllowance } from ${JSON.stringify(pathToFileURL(join(workspace, "runtime-codex-allowance.ts")).href)};
import { ModelRegistry, VERSION } from "@earendil-works/pi-coding-agent";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const workspace = ${JSON.stringify(workspace)};

export default function(pi) {
  let inspect;
  bifrost({
    ...pi,
    registerCommand(name, definition) {
      if (name === "bifrost") inspect = definition.handler;
      return pi.registerCommand(name, definition);
    },
    on(name, handler) {
      if (name !== "turn_start" && name !== "turn_end") return pi.on(name, handler);
      return pi.on(name, (event, ctx) => handler(event, {
        ...ctx,
        ui: new Proxy(ctx.ui, {
          get(target, key) {
            if (key === "notify") return (message, level) => {
              appendFileSync(join(workspace, "fixture-notices.jsonl"), JSON.stringify({ message, level }) + "\\n");
              return target.notify(message, level);
            };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      }));
    },
  });
  let recorded = false;
  pi.on("turn_start", (_event, ctx) => {
    if (recorded) return;
    recorded = true;
    const proof = {
      sameRegistryClass: ctx.modelRegistry instanceof ModelRegistry,
      version: VERSION,
      transport: pi.getSettings().transport,
      qualified: false,
    };
    try {
      proof.qualified = codexAllowance.hostRejection(pi, ctx) === undefined;
    } catch (error) {
      proof.error = String(error);
    }
    writeFileSync(join(workspace, "fixture-host.json"), JSON.stringify(proof));
  });
  pi.registerCommand("fixture-inspect", {
    description: "Fixture-only read of the current session's real command",
    handler: async (_args, ctx) => {
      const old = console.error;
      const lines = [];
      console.error = (...args) => lines.push(args.join(" "));
      try {
        await inspect("inspect --json", { ...ctx, mode: "print", hasUI: false });
        await inspect("inspect", { ...ctx, mode: "print", hasUI: false });
      } finally { console.error = old; }
      const json = lines.find(line => line.startsWith("[bifrost-json] "));
      if (!json) throw Error("missing native inspect JSON");
      writeFileSync(join(workspace, "fixture-inspect.json"), json.slice("[bifrost-json] ".length));
      writeFileSync(join(workspace, "fixture-inspect.txt"), lines.filter(line => !line.startsWith("[bifrost-json] ")).join("\\n"));
    },
  });
}
`;
// Pi loads TypeScript through its virtual-module resolver. A native ESM
// entrypoint is retained solely as a different-module negative control.
for (const suffix of ["ts", "mjs"]) {
  writeFileSync(join(workspace, "fixture-extension." + suffix), source);
}
