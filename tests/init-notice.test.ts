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

type NoticeRenderer = (
  entry: unknown,
  options: { expanded?: boolean; keyHint: (key: string, fallback: string) => string },
  theme: unknown,
) => { render(width: number): readonly string[] };

function captureNoticeRenderer(): NoticeRenderer {
  const renderers: NoticeRenderer[] = [];
  registerBifrostNotices({
    registerEntryRenderer: (_type: string, renderer: NoticeRenderer) => { renderers.push(renderer); },
    appendEntry: () => {},
  } as never);
  assert.ok(renderers[0], "the notice renderer is registered");
  return renderers[0];
}

const noticeTheme = {
  colors: {
    toolPendingBg: { kind: "rgb" as const, r: 0, g: 0, b: 0 },
    muted: { kind: "rgb" as const, r: 17, g: 17, b: 17 },
    success: { kind: "rgb" as const, r: 34, g: 34, b: 34 },
    warning: { kind: "rgb" as const, r: 51, g: 51, b: 51 },
    error: { kind: "rgb" as const, r: 68, g: 68, b: 68 },
  },
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
};

it("rejects invalid persisted notice shapes instead of rendering garbage", () => {
  const renderer = captureNoticeRenderer();
  const render = (data: unknown) =>
    renderer({ data }, { expanded: true, keyHint: () => "ctrl+o expand" }, noticeTheme).render(80);
  const invalid: unknown[] = [
    null, [1, 2], "entry",
    { title: "T", message: "m", level: "bogus" },
    { title: "T", message: "m" },
    { title: 42, message: "m", level: "info" },
    { message: "m", level: "info" },
    { title: "T", message: 5, level: "info" },
    { title: "T", message: "m", level: "info", details: "abc" },
    { title: "T", message: "m", level: "info", details: ["ok", 7] },
    { title: "T", message: "m", level: "info", expandedDetails: [null] },
  ];
  for (const data of invalid) {
    assert.throws(() => render(data), TypeError, JSON.stringify(data));
    assert.throws(() => render(data), /Invalid Bifrost notice entry/, JSON.stringify(data));
  }
});

it("still omits a missing or null notice message", () => {
  const renderer = captureNoticeRenderer();
  for (const data of [{ title: "T", level: "info" }, { title: "T", message: null, level: "info" }]) {
    const lines = renderer({ data }, { expanded: false, keyHint: () => "hint" }, noticeTheme)
      .render(80).join("\n");
    assert.match(lines, /T/);
  }
});

it("writes headless notices to stderr rather than appending", () => {
  const lines: string[] = [];
  const previous = console.error;
  console.error = (message: string) => { lines.push(message); };
  try { log({ hasUI: false } as never, "Init", "not saved", "error"); }
  finally { console.error = previous; }
  assert.deepEqual(lines, ["[bifrost] Init: not saved"]);
});
