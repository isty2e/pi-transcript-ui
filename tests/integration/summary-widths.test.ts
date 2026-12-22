import { withPurpose } from "../fixtures/purpose.js";
import { expect, it, vi } from "vitest";
import { Container, Text, visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { initTheme, ToolExecutionComponent, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { groupingPolicy, relatedGroupingPolicy } from "../../src/grouping-policy.js";
import { defaultSettings } from "../../src/settings.js";
import { attachTranscriptPresentation } from "../../src/wiring.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

it.each([
  {grouped: false, rowMaxWidth: 120}, {grouped: true, rowMaxWidth: 120},
  {grouped: false, rowMaxWidth: "auto"}, {grouped: true, rowMaxWidth: "auto"},
] as const)("fits $rowMaxWidth summaries on resize without altering native bodies (grouped=$grouped)", ({grouped, rowMaxWidth}) => {
  initTheme();
  const definition: ToolDefinition = { name: "bash", label: "Bash", description: "fixture", parameters: { type: "object", properties: {command: {type: "string"}}, required: ["command"] },
    execute: async () => ({ content: [], details: undefined }), renderCall: () => new Text("NATIVE CALL", 0, 0), renderResult: () => new Text("NATIVE RESULT", 0, 0) };
  const chat = new Container(), root = new Container(); root.addChild(chat);
  const tools = [0, 1].slice(0, grouped ? 2 : 1).map((id) => {
    const tool = new ToolExecutionComponent("bash", String(id), { command: "npm test -- " + "한글🧪".repeat(40) }, {}, definition, { requestRender: vi.fn() } as never, "/tmp");
    tool.markExecutionStarted();
    tool.updateResult({ content: [{ type: "text", text: "a\nb" }], isError: id === 0 });
    tool.setExpanded(true); chat.addChild(tool); return tool;
  });
  const widths = [60, 40, 31, 12, 4, 1, 240, 40, 60];
  const originals = tools.map((tool) => new Map(widths.map((width) => [width, tool.render(width)])));
  let outputPad = 1;
  const dispose = attachTranscriptPresentation(root, { getTheme: () => ({ bold: (s) => `\x1b[1m${s}\x1b[22m`,
    fg: (kind, s) => kind === "error" ? `\x1b[31m${s}\x1b[39m` : s }),
    requestRender: vi.fn(), outputPad: () => outputPad, ...(grouped ? { grouping: relatedGroupingPolicy({ bash: "explore" }) } : {}),
    displayLimits: { rowMaxWidth, commandMaxWidth: 240, intentMaxWidth: 20 }, ...withPurpose("테스트 환경과 실행 결과 확인") });
  try {
    for (const width of widths) for (const [index, tool] of tools.entries()) {
      const lines = tool.render(width);
      const prefix = grouped ? index === 0 ? 3 : 1 : 2;
      const inset = width > 2 ? outputPad : 0;
      expect(lines.slice(prefix)).toEqual(originals[index]!.get(width));
      const ceiling = Math.min(width - inset, rowMaxWidth === "auto" ? width : inset + rowMaxWidth);
      expect(lines.slice(0, prefix).every((line) => visibleWidth(line) <= ceiling)).toBe(true);
      const heading = stripTerminalSequences(lines[prefix - 1]!);
      if (width >= 40) {
        expect(heading.length - heading.trimStart().length).toBe(inset + (grouped ? 2 : 0));
        expect(heading).toContain("npm test");
        expect(lines[prefix - 1]!.includes("\x1b[31m")).toBe(index === 0);
      }
      if (width === 240 && rowMaxWidth === "auto") expect(visibleWidth(heading)).toBeGreaterThan(120);
      if (width === 1 && index === 0) expect(heading).toBe("!");
    }
    outputPad = 0;
    const top = tools[0]!.render(60).map(stripTerminalSequences);
    expect(top[1]).toMatch(/^\S/);
    for (const tool of tools) tool.setExpanded(false);
    expect(chat.render(40).every((line) => visibleWidth(line) <= 40)).toBe(true);
  } finally { dispose(); }
});

it("fits a custom group heading before the call count and failure status", () => {
  initTheme();
  const {root, chat} = nativeTranscript();
  const completed = "Inspecting recorded command results ".repeat(3).trim();
  for (const isError of [false, true]) {
    const tool = nativeTool({name: "bash", id: String(isError), args: {command: "echo " + "x".repeat(135)}, definition: undefined});
    tool.markExecutionStarted();
    tool.updateResult({content: [], isError});
    chat.addChild(tool);
  }
  const grouping = groupingPolicy({...defaultSettings().grouping,
    rules: [{matchAny: {tools: ["bash"]}, heading: {completed}}]});
  const detach = attachTranscriptPresentation(root, {
    getTheme: () => ({bold: s => s, fg: (_kind, s) => s}), requestRender: vi.fn(), grouping, outputPad: () => 1,
  });
  const render = (width: number) => chat.render(width).map(stripTerminalSequences);
  try {
    const folded = render(60).find(line => line.includes("2 commands"))!;
    expect(folded).toMatch(/^ ▸ Inspecting recorded.*… · Ran 2 commands — 1 failed$/);
    expect(visibleWidth(folded)).toBe(59);
    expect(render(180)).toContain(` ▸ ${completed} · Ran 2 commands — 1 failed`);

    detach.targets().find(target => target.kind === "group")!.setExpanded(true);
    const lines = render(60);
    expect(lines.find(line => line.includes("2 commands"))).toMatch(/^ ▾ /);
    const members = lines.filter(line => line.includes("echo "));
    expect(members).toHaveLength(2);
    for (const member of members) {
      expect(member).toMatch(/^ {3}\S/);
      expect(visibleWidth(member)).toBe(59);
    }
  } finally { detach(); }
});
