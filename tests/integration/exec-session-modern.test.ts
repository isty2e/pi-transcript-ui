import { expect, it, vi } from "vitest";
import { ToolExecutionComponent, createBashToolDefinition, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import { theme } from "../fixtures/pi-theme.js";

it.each(["exec_command", "write_stdin"])("preserves the selected host %s component and its current native title", name => {
  initTheme("dark", false);
  const parameters = name === "exec_command"
    ? { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] }
    : { type: "object", properties: { session_id: { type: "number" }, chars: { type: "string" } }, required: ["session_id"] };
  const definition = { name, label: name, description: "Native renderer fixture", parameters,
    execute: vi.fn(async () => ({ content: [] })),
    renderCall: () => new Text("Native supplied title\nfull input source", 0, 0),
    renderResult: () => new Text("Original modern output", 0, 0) };
  const args = name === "exec_command" ? { cmd: "npm test" } : { session_id: 73 };
  const component = new ToolExecutionComponent(name, "modern", args, {}, definition as never, { requestRender: vi.fn() } as never, "/tmp") as unknown as NativeToolComponent;
  const result = { content: [{ type: "text" as const, text: "receipt" }], details: { chunkId: "abc", wallTimeSeconds: 0.1, exitCode: 7 }, isError: false };
  component.updateResult(result);
  component.setExpanded(true);
  const widths = [24, 80, 120];
  const original = new Map(widths.map(width => [width, component.render(width)]));
  const root = new Container(); const chat = new Container(); root.addChild(chat); chat.addChild(component);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    for (const width of widths) {
      const rows = component.render(width);
      expect(rows[0]).toBe("");
      expect(stripTerminalSequences(rows[1]!)).toMatch(/^▾ /);
      expect(rows.slice(2)).toEqual(original.get(width));
    }
    dispose.targets()[0]!.setExpanded(false);
    const compact = stripTerminalSequences(component.render(120).join("\n"));
    expect(compact).toContain(name === "exec_command" ? "Ran npm test (exit 7)" : "Checked output (exit 7)");
    dispose.targets()[0]!.setExpanded(true);
    expect(component.render(80).slice(2)).toEqual(original.get(80));
    expect(component.args).toBe(args); expect(component.result).toBe(result); expect(component.toolDefinition).toBe(definition);
  } finally { dispose(); }
  expect(component.render(80)).toEqual(original.get(80));
  expect(definition.execute).not.toHaveBeenCalled();
});

it("groups supported shell launches but stops at a shell-session output check", () => {
  initTheme("dark", false);
  const root = new Container(), chat = new Container();
  root.addChild(chat);
  const add = (name: string, args: object, parameters: object) => {
    const result = {content: [{type: "text" as const, text: "output"}], isError: false};
    const tool = new ToolExecutionComponent(name, String(chat.children.length), args, {},
      {name, parameters} as never, {requestRender() {}} as never, "/tmp");
    tool.updateResult(result);
    chat.addChild(tool);
  };
  const bash = createBashToolDefinition("/tmp").parameters;
  add("bash", {command: "printf first"}, bash);
  add("exec_command", {cmd: "printf second"}, {
    type: "object", properties: {cmd: {type: "string"}}, required: ["cmd"],
  });
  add("write_stdin", {session_id: 73}, {
    type: "object", properties: {session_id: {type: "number"}, chars: {type: "string"}}, required: ["session_id"],
  });
  add("bash", {command: "printf third"}, bash);
  const detach = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender() {}});
  try {
    const targets = detach.targets();
    expect(targets.map(target => stripTerminalSequences(target.label))).toEqual([
      expect.stringContaining("Ran 2 commands"), expect.stringContaining("Checked output"), expect.stringContaining("Ran printf third"),
    ]);
    targets[0]!.setExpanded(true);
    expect(detach.targets().filter(target => target.parent === targets[0]).map(target => stripTerminalSequences(target.label))).toEqual([
      expect.stringContaining("Ran printf first"), expect.stringContaining("Ran printf second"),
    ]);
  } finally { detach(); }
});
