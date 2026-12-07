import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [workspace, origin, repository] = process.argv.slice(2);
assert.ok(workspace && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && repository);
const extension = pathToFileURL(join(repository, "index.ts")).href;
const source = `
import bifrost from ${JSON.stringify(extension)};
import assert from "node:assert/strict";
const originalFetch = globalThis.fetch;
const realNow = Date.now;
const realMonotonic = performance.now.bind(performance);
let clockOffset = 0;
let firstUsageAt, pressureShownAt, pressureRealShownAt;
let widgetActive = false, requireLiveWidget = false;
Date.now = () => realNow() + clockOffset;
Object.defineProperty(performance, "now", { configurable: true, value: () => realMonotonic() + clockOffset });
const usageOrigin = "https://chatgpt.com";
const localOrigin = ${JSON.stringify(origin)};
globalThis.fetch = (input, init) => {
  const requestUrl = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
  const url = new URL(requestUrl);
  if (url.origin === usageOrigin && url.pathname === "/backend-api/wham/usage") {
    firstUsageAt ??= performance.now();
    appendFileSync(join(${JSON.stringify(workspace)}, "fixture-usage.jsonl"), JSON.stringify({ method: init?.method ?? "GET", path: url.pathname }) + "\\n");
  }
  const hostRefresh = url.origin === "https://auth.openai.com" && url.pathname === "/oauth/token";
  return originalFetch(url.origin === usageOrigin || hostRefresh ? new URL(url.pathname + url.search, localOrigin) : input, init).then(response => {
    if (requireLiveWidget && url.origin === usageOrigin && url.pathname === "/backend-api/wham/usage") {
      const remainingWidgetMs = pressureShownAt + 30_000 - performance.now();
      const remainingRealMs = pressureRealShownAt + 30_000 - realMonotonic();
      assert.ok(widgetActive && remainingWidgetMs > 8000 && remainingRealMs > 8000, "healthy response must arrive while pressure widget remains live");
      writeFileSync(join(workspace, "fixture-recovery.json"), JSON.stringify({ healthyResponseWithLiveWidget: true, remainingWidgetMs, remainingRealMs }));
      requireLiveWidget = false;
    }
    return response;
  });
};
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const workspace = ${JSON.stringify(workspace)};
export default function(pi) {
  let inspect, expireOnApply = false;
  function observeContext(ctx) {
    return { ...ctx, ui: new Proxy(ctx.ui, {
      get(target, key) {
        if (key === "setWidget") return (id, lines, options) => {
          if (id === "bifrost-dimout") {
            widgetActive = Array.isArray(lines) && lines.length > 0;
            if (widgetActive) { pressureShownAt = performance.now(); pressureRealShownAt = realMonotonic(); }
          }
          return target.setWidget(id, lines, options);
        };
        if (key === "notify") return (message, level) => {
          appendFileSync(join(workspace, "fixture-notices.jsonl"), JSON.stringify({ message, level }) + "\\n");
          return target.notify(message, level);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) };
  }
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
    registerVirtualModel(definition) {
      return pi.registerVirtualModel({ ...definition, route: (request, ctx) => definition.route(request, observeContext(ctx)) });
    },
    on(name, handler) {
      if (name !== "turn_start" && name !== "turn_end") return pi.on(name, handler);
      return pi.on(name, (event, ctx) => handler(event, observeContext(ctx)));
    },
  });
  pi.on("tool_execution_start", event => {
    if (expireOnApply && event.toolName === "bifrost_config" && event.args.operation === "apply") {
      clockOffset += 121_000;
      expireOnApply = false;
    }
  });
  pi.registerCommand("fixture-expire-on-apply", {
    description: "Fixture-only retry expiry after read-only setup checks",
    handler: async () => { expireOnApply = true; },
  });
  pi.registerCommand("fixture-advance", {
    description: "Fixture-only allowance freshness boundary",
    handler: async () => { clockOffset += 121_000; },
  });
  pi.registerCommand("fixture-pressure-clock", {
    description: "Fixture-only delay pressure presentation after startup acquisition",
    handler: async () => { clockOffset += 15_000; },
  });
  pi.registerCommand("fixture-ready-refresh", {
    description: "Fixture-only spacing boundary before widget expiry",
    handler: async () => {
      assert.ok(firstUsageAt !== undefined && widgetActive);
      clockOffset += Math.ceil(Math.max(0, firstUsageAt + 31_000 - performance.now()));
      assert.ok(pressureShownAt + 30_000 - performance.now() > 10_000, "refresh must leave a live pressure widget");
      requireLiveWidget = true;
    },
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
