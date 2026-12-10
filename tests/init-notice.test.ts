import { it } from "node:test";
import assert from "node:assert/strict";
import { log, registerBifrostNotices } from "../ui/notice.ts";

it("appends an init notice in TUI and falls back when append fails", () => {
  const entries: unknown[] = [];
  const notifications: string[] = [];
  const pi = { registerEntryRenderer: () => {}, appendEntry: (...args: unknown[]) => entries.push(args) };
  registerBifrostNotices(pi as never);
  const ctx = { mode: "tui", hasUI: true, ui: { notify: (message: string) => notifications.push(message) } };
  log(ctx as never, "Init", "Routing disabled", "warning");
  assert.equal(entries.length, 1);
  assert.match(JSON.stringify(entries), /Routing disabled/);
  pi.appendEntry = () => { throw new Error("no session"); };
  log(ctx as never, "Init", "not saved", "error");
  assert.deepEqual(notifications, ["Init: not saved"]);
});

it("keeps expandable details reachable when the host expands the entry", () => {
  type Renderer = (
    entry: unknown,
    options: { expanded?: boolean; keyHint: (key: string, description: string) => string },
    theme: unknown,
  ) => { render(width: number): readonly string[] };
  const renderers: Renderer[] = [];
  registerBifrostNotices({
    registerEntryRenderer: (_type: string, renderer: Renderer) => { renderers.push(renderer); },
    appendEntry: () => {},
  } as never);
  const renderer = renderers[0];
  assert.ok(renderer, "the notice renderer is registered");
  const rgb = (r: number, g: number, b: number) => ({ kind: "rgb" as const, r, g, b });
  const theme = {
    colors: {
      toolPendingBg: rgb(0, 0, 0), muted: rgb(17, 17, 17), success: rgb(34, 34, 34),
      warning: rgb(51, 51, 51), error: rgb(68, 68, 68),
    },
    fg: (_color: string, text: string) => text,
    style: (text: string) => text,
    bold: (text: string) => text,
  };
  const entry = { data: { title: "Probe", message: "2 models", level: "warning",
    details: ["collapsed detail"], expandedDetails: ["full detail"] } };
  const render = (expanded: boolean) =>
    renderer(entry, { expanded, keyHint: () => "ctrl+o expand" }, theme).render(80).join("\n");

  const collapsed = render(false);
  assert.match(collapsed, /collapsed detail/u);
  assert.doesNotMatch(collapsed, /full detail/u);
  assert.match(collapsed, /ctrl\+o expand/u, "the collapsed entry names the host keybinding");

  const expanded = render(true);
  assert.match(expanded, /full detail/u, "expanded details stay reachable on the pinned host");
  assert.doesNotMatch(expanded, /collapsed detail/u);
  assert.doesNotMatch(expanded, /ctrl\+o expand/u);
});

it("writes headless notices to stderr rather than appending", () => {
  const lines: string[] = [];
  const previous = console.error;
  console.error = (message: string) => { lines.push(message); };
  try { log({ hasUI: false } as never, "Init", "not saved", "error"); }
  finally { console.error = previous; }
  assert.deepEqual(lines, ["[bifrost] Init: not saved"]);
});
