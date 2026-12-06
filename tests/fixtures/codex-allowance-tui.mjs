import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [workspace, origin, repository] = process.argv.slice(2);
assert.ok(workspace && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && repository);
const extension = pathToFileURL(join(repository, "index.ts")).href;
const source = `
import bifrost from ${JSON.stringify(extension)};
const originalFetch = globalThis.fetch;
const realNow = Date.now;
const realMonotonic = performance.now.bind(performance);
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
Object.defineProperty(performance, "now", { configurable: true, value: () => realMonotonic() + clockOffset });
const usageOrigin = "https://chatgpt.com";
const localOrigin = ${JSON.stringify(origin)};
globalThis.fetch = (input, init) => {
  const requestUrl = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
  const url = new URL(requestUrl);
  if (url.origin === usageOrigin && url.pathname === "/backend-api/wham/usage") {
    appendFileSync(join(${JSON.stringify(workspace)}, "fixture-usage.jsonl"), JSON.stringify({ method: init?.method ?? "GET", path: url.pathname }) + "\\n");
  }
  const hostRefresh = url.origin === "https://auth.openai.com" && url.pathname === "/oauth/token";
  return originalFetch(url.origin === usageOrigin || hostRefresh ? new URL(url.pathname + url.search, localOrigin) : input, init);
};
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const workspace = ${JSON.stringify(workspace)};
export default function(pi) {
  let inspect;
  bifrost({
    ...pi,
    appendEntry(type, data) {
      if (type === "bifrost-notice") appendFileSync(join(workspace, "fixture-notices.jsonl"), JSON.stringify({ entryType: type, ...data }) + "\\n");
      return pi.appendEntry(type, data);
    },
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
  pi.registerCommand("fixture-advance", {
    description: "Fixture-only allowance freshness boundary",
    handler: async () => { clockOffset += 121_000; },
  });
  pi.registerCommand("fixture-reload-models", {
    description: "Fixture-only native model binding refresh and Bifrost reload",
    handler: async (_args, ctx) => {
      await ctx.modelRegistry.refresh({ allowNetwork: false });
      await inspect("reload", ctx);
    },
  });
  pi.registerCommand("fixture-inspect", {
    description: "Fixture-only inspect read",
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
writeFileSync(join(workspace, "fixture-extension.ts"), source);
