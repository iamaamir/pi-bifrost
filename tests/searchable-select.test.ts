import assert from "node:assert/strict";
import { it } from "node:test";
import { getKeybindings, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { searchableSelect } from "../ui/searchable-select.ts";

it("forwards mouse wheel and clicks while keeping search usable", async () => {
  let component!: Component;
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const ctx = { ui: { custom: (factory: Function) => new Promise((done) => {
    component = factory({ requestRender() {} }, theme, getKeybindings(), done);
  }) } };
  const result = searchableSelect(ctx as never, {
    title: "Pick", warning: "Warning", placeholder: "Search", noMatch: "No matches", selectedLabel: "Selected",
    items: [{ label: "Alpha", value: "alpha" }, { label: "Beta", value: "beta" }],
  });
  let lines = component.render(80);
  const row = lines.findIndex((line) => line.includes("Alpha"));
  assert.ok(row >= 0);
  const event = (type: TuiMouseEvent["type"], y: number, wheelDelta = 0): TuiMouseEvent => ({
    type, x: 2, y, screenX: 2, screenY: y, width: 80, height: lines.length,
    button: type === "wheel" ? "none" : "left", shift: false, alt: false, ctrl: false, clickCount: 1, wheelDelta,
  });
  assert.ok(component.handleMouse?.(event("wheel", row, 1))?.handled);
  lines = component.render(80);
  assert.match(lines.find((line) => line.includes("Beta"))!, /→.*Beta/);
  component.handleInput?.("Alpha");
  lines = component.render(80);
  const filteredRow = lines.findIndex((line) => line.includes("→") && line.includes("Alpha"));
  assert.ok(filteredRow >= 0);
  assert.equal(lines.some((line) => line.includes("Beta")), false);
  assert.ok(component.handleMouse?.(event("press", filteredRow))?.handled);
  assert.ok(component.handleMouse?.(event("click", filteredRow))?.handled);
  assert.equal(await result, "alpha");
});
