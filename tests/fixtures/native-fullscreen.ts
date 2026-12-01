import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { Container, Text, TuiAltScreen, type Terminal } from "@earendil-works/pi-tui";

const { createChatViewport } = await import(join(getPackageDir(), "dist/modes/interactive/chat-viewport.js")) as
  typeof import("../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js");

export function fullscreenInput(document: Container) {
  let input: (data: string) => void = () => {};
  const noop = () => {};
  const terminal: Terminal = {
    columns: 100, rows: 50, kittyProtocolActive: false,
    start: onInput => { input = onInput; }, stop: noop, drainInput: async () => {}, write: noop, moveBy: noop,
    hideCursor: noop, showCursor: noop, clearLine: noop, clearFromCursor: noop, clearScreen: noop,
    setTitle: noop, setProgress: noop, setProgramStatus: noop,
  };
  const tui = new TuiAltScreen(terminal);
  const viewport = createChatViewport({
    document, pendingMessages: new Container(), status: new Container(), editor: new Text("EDITOR"), footer: new Text("FOOTER"),
  });
  tui.addChild(document);
  tui.setLayoutRoot(viewport.root);
  tui.start();

  return {
    clickLine(line: number) {
      tui.renderNow();
      input(`\x1b[<0;2;${line + 1}M`);
      input(`\x1b[<0;2;${line + 1}m`);
      tui.renderNow();
    },
    stop: () => tui.stop(),
  };
}
