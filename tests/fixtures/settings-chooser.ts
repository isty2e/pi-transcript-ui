import { getKeybindings, stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { theme } from "./pi-theme.js";

interface Choice {
  readonly title: string;
  readonly choose?: string;
  readonly resize?: number;
}

/** Drive the actual Pi list with arrow/Enter/Escape keys, not mocked selection labels. */
export function settingsChooser(steps: Choice[], initialRows = 15): ExtensionContext["ui"]["custom"] {
  return async function custom<T>(factory: (
    tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (result: T) => void,
  ) => ReturnType<Parameters<ExtensionContext["ui"]["custom"]>[0]>): Promise<T> {
    const step = steps.shift();
    if (!step) throw new Error("Unexpected settings list");
    const terminal = {rows: initialRows};
    const tui = {terminal, requestRender() {}} as unknown as TUI;
    return new Promise<T>((resolve, reject) => {
      void Promise.resolve().then(async () => {
        const component = await factory(tui, theme, getKeybindings() as KeybindingsManager, resolve);
        const width = 52;
        const render = () => {
          const lines = component.render(width).map(stripTerminalSequences);
          expect(lines[0]).toContain(step.title);
          expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
          expect(lines.length).toBeLessThanOrEqual(terminal.rows);
          return lines;
        };
        if (step.choose === undefined) {
          render();
          component.handleInput?.("\x1b");
          return;
        }
        for (let move = 0; move < 28; move++) {
          const focused = render().find(line => line.startsWith("→ "));
          if (focused?.trimEnd().endsWith(step.choose)) {
            if (step.resize !== undefined) {
              terminal.rows = step.resize;
              expect(render().find(line => line.startsWith("→ "))?.trimEnd()).toBe(focused.trimEnd());
            }
            component.handleInput?.("\r");
            return;
          }
          component.handleInput?.("\x1b[B");
        }
        throw new Error("Unreachable setting choice: " + step.choose);
      }).catch(reject);
    });
  };
}
