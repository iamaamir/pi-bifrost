import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Input, SelectList, Text, fuzzyFilter, type SelectItem, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";

/** Present searchable items; return the selected value, or undefined on cancel. */
export async function searchableSelect(
  ctx: ExtensionContext,
  options: { title: string; warning: string; placeholder: string; noMatch: string; selectedLabel: string; items: SelectItem[] },
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    container.addChild(new Text(theme.fg("accent", theme.bold(options.title))));
    container.addChild(new Text(theme.fg("warning", options.warning)));
    const search = new Input({ placeholder: options.placeholder });
    container.addChild(search);
    const listContainer = new Container();
    container.addChild(listContainer);
    const selectedDetail = new Text();
    let list: SelectList;
    const updateList = () => {
      const query = search.getValue();
      const matches = query ? fuzzyFilter(options.items, query, (item) => item.label) : options.items;
      list = new SelectList(matches, Math.min(options.items.length, 10), {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: () => theme.fg("warning", `  ${options.noMatch}`),
      });
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done(undefined);
      listContainer.clear();
      listContainer.addChild(list);
    };
    updateList();
    container.addChild(selectedDetail);
    container.addChild(new Text(theme.fg("muted", "type to search · ↑↓ navigate · enter select · esc cancel")));
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    return {
      get focused() { return search.focused; },
      set focused(value: boolean) { search.focused = value; },
      render: (width: number) => {
        const selected = list.getSelectedItem();
        selectedDetail.setText(
          selected && selected.value && visibleWidth(selected.value) > width - 4
            ? `${options.selectedLabel}: ${selected.value}`
            : "",
        );
        return container.render(width);
      },
      invalidate: () => container.invalidate(),
      handleMouse: (event: TuiMouseEvent) => container.handleMouse(event),
      handleInput(data: string) {
        if (keybindings.matches(data, "tui.select.up") || keybindings.matches(data, "tui.select.down") ||
            keybindings.matches(data, "tui.select.confirm") || keybindings.matches(data, "tui.select.cancel")) {
          list.handleInput(data);
        } else {
          const previous = search.getValue();
          search.handleInput(data);
          if (search.getValue() !== previous) updateList();
        }
        tui.requestRender();
      },
    };
  });
}
