import { expect, it, vi } from "vitest";
import { initTheme, createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CallHistory } from "../../src/transcript/calls.js";
import { defaultSettings } from "../../src/settings.js";
import { relatedGroupingPolicy } from "../../src/grouping-policy.js";
import { attachTranscriptPresentation } from "../../src/wiring.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

it.each([false, true].flatMap(grouped => ["running", "success", "error"].map(state => ({ grouped, state }))))(
  "styles intent with the live theme while preserving native bodies ($grouped, $state)", ({ grouped, state }) => {
    initTheme();
    const { root, chat } = nativeTranscript();
    const calls = new CallHistory();
    const definition = createBashToolDefinition("/tmp");
    const content = Array.from({length: grouped ? 2 : 1}, (_, i) => ({
      type: "toolCall", id: String(i), name: "bash", arguments: Object.freeze({command: "printf 'hello'"}),
    }));
    const assistant = {role: "assistant", stopReason: "toolUse", content};
    calls.finalize(assistant, assistant, new Map(content.map(({id}) => [id, "출력 확인"])), new Map([["bash", definition.parameters]]));
    const widths = [1, 12, 48, 120];
    const tools = content.map(({id, name, arguments: args}) => {
      const tool = nativeTool({name, id, args, definition});
      const event = {toolName: name, toolCallId: id, args};
      calls.execution(event);
      if (state !== "running") {
        const result = {content: [{type: "text" as const, text: "original output\nsecond line"}], isError: state === "error"};
        calls.execution(event, result);
        tool.updateResult(result);
      }
      tool.setExpanded(true);
      chat.addChild(tool);
      return tool;
    });
    const bodies = tools.map(tool => new Map(widths.map(width => [width, tool.render(width)])));
    let intentColor = "90";
    const theme = { bold: (text: string) => text,
      fg: (kind: string, text: string) => `\x1b[${kind === "thinkingText" ? intentColor : "31"}m${text}\x1b[39m` };
    const detach = attachTranscriptPresentation(root, {
      getTheme: () => theme, requestRender: vi.fn(), calls, intentPolicy: defaultSettings().intent,
      ...(grouped ? { grouping: relatedGroupingPolicy({ bash: "explore" }) } : {}),
    });
    try {
      for (const color of ["90", "94"]) {
        intentColor = color;
        for (const [index, tool] of tools.entries()) for (const width of widths) {
          const rows = tool.render(width);
          const prefix = grouped ? index === 0 ? 3 : 1 : 2;
          expect(rows.slice(prefix)).toEqual(bodies[index]!.get(width));
          expect(rows.slice(0, prefix).every(row => visibleWidth(row) <= width)).toBe(true);
          if (width === 120) {
            expect(rows[prefix - 1]).toContain(theme.fg("thinkingText", " — 출력 확인"));
            if (grouped && index === 0) expect(rows[1]).not.toContain(theme.fg("thinkingText", " — 출력 확인"));
          }
          expect(Reflect.get(tool, "args")).toBe(content[index]!.arguments);
        }
      }
    } finally { detach(); }
    for (const [index, tool] of tools.entries()) expect(tool.render(120)).toEqual(bodies[index]!.get(120));
  },
);
