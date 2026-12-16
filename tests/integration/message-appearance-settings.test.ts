import { expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createReadToolDefinition, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { defaultSettings, parseSettings, parseSettingsDocument, selectedProfile } from "../../src/settings.js";
import { FAILURE_HIGHLIGHT_PARTS, resolveAppearance } from "../../src/transcript-appearance.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";

it("applies the same saved appearance to messages and groups without refolding open tools", async () => {
  const f = await compactionFixture({ extraTools: ["grep", "read", "bash"] });
  f.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [
    {name: "read", description: "Read", parameters: createReadToolDefinition("/fixture").parameters}]});
  f.manager.appendMessage({ role: "user", content: [{ type: "text", text: "Compare the saved files" }], timestamp: 0 });
  f.manager.appendMessage({ role: "assistant", timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse", content: [
      { type: "toolCall", id: "scan", name: "grep", arguments: { pattern: "TODO" } },
      ...["first", "second"].map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: "/fixture/" + id + ".txt" } })),
      { type: "toolCall", id: "after", name: "bash", arguments: { command: "echo AFTER" } },
    ] });
  f.manager.appendMessage({ role: "toolResult", toolCallId: "scan", toolName: "grep", timestamp: 2,
    isError: false, content: [{ type: "text", text: "first.txt:1: TODO" }] });
  for (const id of ["first", "second"]) f.manager.appendMessage({ role: "toolResult", toolCallId: id,
    toolName: "read", timestamp: 2, isError: false, content: [{ type: "text", text: id }] });
  f.manager.appendMessage({ role: "toolResult", toolCallId: "after", toolName: "bash", timestamp: 3,
    isError: false, content: [{ type: "text", text: "FOLLOWING TOOL BODY" }] });
  f.draw();

  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const command = runner.getCommand("transcript-ui")!;
  const select = vi.spyOn(ctx.ui, "select");
  vi.spyOn(ctx.ui, "custom").mockResolvedValue(undefined);
  const file = join(f.directory, "transcript-settings.json");

  const edit = async (setting: "Transcript appearance" | "Tool row style" | "Tool caption format",
    before: string, after: string, action: "Save" | "Cancel") => {
    for (const choice of ["Appearance", `${setting}: ${before}`, after, "Back", action]) select.mockResolvedValueOnce(choice);
    await command.handler("settings", ctx);
  };
  const change = (before: string, after: string, action: "Save" | "Cancel" = "Save") => edit("Transcript appearance", before, after, action);
  const style = (before: string, after: string, action: "Save" | "Cancel" = "Save") => edit("Tool row style", before, after, action);
  const lines = f.lines();
  const nativeUser = lines.find(line => line.includes("Compare the saved files"));
  const click = (rows: readonly string[], find: (line: string) => boolean) => {
    const y = rows.findIndex(find);
    expect(y).toBeGreaterThanOrEqual(0);
    expect(f.mode.chatContainer.handleMouse({ type: "click", button: "left", x: 0, y, width: 100, height: rows.length,
      screenX: 0, screenY: y, shift: false, alt: false, ctrl: false })?.handled).toBe(true);
  };
  const exploration = 'Searched "TODO" · Read 2 files (2 lines)';
  click(lines, line => line === "▸ " + exploration);
  const members = () => f.lines().filter(line => /first\.txt|second\.txt/.test(line));
  const openMembers = members();
  expect(openMembers).toHaveLength(2);

  await change("Classic", "Codex-like");
  expect(f.lines()).toContain("› Compare the saved files");
  const codexMembers = openMembers.map(line => line.replace("▸ ", "• "));
  expect(members()).toEqual(codexMembers);
  await edit("Tool caption format", "Follow style (Activity)", "Call", "Save");
  expect(f.lines()).toContain("• 1 search, 2 reads");
  expect(members().filter(line => /Read\(/.test(line))).toHaveLength(2);
  await edit("Tool caption format", "Call", "Follow style (Activity)", "Save");
  expect(members()).toEqual(codexMembers);
  click(f.lines(), line => line === "• " + exploration);
  const folded = f.lines();
  expect(folded).toContain("• " + exploration);
  expect(folded).toContain('  └ Searched "TODO"');
  expect(folded).toContain("    Read /fixture/first.txt");
  expect(folded).toContain("    Read /fixture/second.txt");
  expect(folded).not.toContain("FOLLOWING TOOL BODY");
  click(folded, line => line.startsWith("• Ran echo AFTER"));
  expect(f.lines().find(line => line.includes("Ran echo AFTER"))).toBe(folded.find(line => line.includes("Ran echo AFTER")));
  expect(f.lines().some(line => line.includes("FOLLOWING TOOL BODY"))).toBe(true);
  click(f.lines(), line => line === "    Read /fixture/second.txt");
  expect(members()).toEqual(codexMembers);

  // An explicit choice matching the current preset stays explicit after a later preset change.
  await style("Preset (Codex-like)", "Codex-like");
  expect(f.lines().some(line => line.includes("FOLLOWING TOOL BODY"))).toBe(true);
  const saved = await readFile(file, "utf8");
  expect(selectedProfile(parseSettingsDocument(JSON.parse(saved))).settings.display).toMatchObject({messageAppearance: "codex", toolRowStyle: "codex"});

  await change("Codex-like", "Claude-like", "Cancel");
  expect(await readFile(file, "utf8")).toBe(saved);
  expect(f.lines()).toContain("› Compare the saved files");

  await runner.emit({ type: "session_start", reason: "reload" });
  f.draw();
  expect(f.lines()).toContain("› Compare the saved files");

  await change("Codex-like", "Claude-like");
  expect(f.lines()).toContain("❯ Compare the saved files");
  const claudeHeading = (line: string) => line === "  " + exploration;
  expect(members()).toEqual([]);
  click(f.lines(), claudeHeading);
  expect(members()).toEqual(codexMembers);
  click(f.lines(), claudeHeading);
  expect(members()).toEqual([]);

  const followingCodex = (line: string) => line.startsWith("• Ran echo AFTER");
  expect(f.lines().some(followingCodex)).toBe(true);
  await style("Codex-like", "Classic", "Cancel");
  expect(f.lines().some(followingCodex)).toBe(true);
  const bodyVisible = () => f.lines().some(line => line.includes("FOLLOWING TOOL BODY"));
  if (!bodyVisible()) click(f.lines(), followingCodex);
  expect(bodyVisible()).toBe(true);
  await style("Codex-like", "Preset (Claude-like)");
  expect(bodyVisible()).toBe(true);
  expect(f.lines().some(line => line.startsWith("⏺ Bash(echo AFTER)"))).toBe(true);
  expect(selectedProfile(parseSettingsDocument(JSON.parse(await readFile(file, "utf8")))).settings.display.toolRowStyle).toBeUndefined();

  const failed = f.mode.chatContainer.children.find(child => child instanceof ToolExecutionComponent && Reflect.get(child, "toolCallId") === "second");
  if (!(failed instanceof ToolExecutionComponent)) throw new Error("Missing second read");
  const second = f.manager.getBranch().find(entry => entry.type === "message" &&
    entry.message.role === "toolResult" && entry.message.toolCallId === "second");
  if (second?.type !== "message" || second.message.role !== "toolResult") throw new Error("Missing read receipt");
  Object.assign(second.message, {content: [{type: "text", text: "Could not read the second file"}], isError: true});
  failed.updateResult(second.message);
  await runner.emit({type: "session_tree", oldLeafId: second.id, newLeafId: second.id});
  const failure = ctx.ui.theme.fg("error", "1 failed");
  const muted = ctx.ui.theme.getFgAnsi("thinkingText");
  expect(f.mode.chatContainer.render(100).some(line => line.includes(muted) && line.includes(failure))).toBe(true);

  await change("Claude-like", "Classic");
  expect(f.lines()).toContain(nativeUser);
  expect(selectedProfile(parseSettingsDocument(JSON.parse(await readFile(file, "utf8")))).settings.display).toEqual(defaultSettings().display);
});

it("saves independent failure emphasis on open tools and keeps explicit defaults across row-style changes", async () => {
  const f = await compactionFixture({extraTools: ["bash"]});
  const command = "git status --short";
  f.manager.appendMessage({role: "assistant", timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse",
    content: [{type: "toolCall", id: "worktree", name: "bash", arguments: {command}}]});
  f.manager.appendMessage({role: "toolResult", toolCallId: "worktree", toolName: "bash", timestamp: 2,
    isError: true, content: [{type: "text", text: "NATIVE ERROR BODY"}]});
  f.draw();

  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const select = vi.spyOn(ctx.ui, "select");
  vi.spyOn(ctx.ui, "custom").mockResolvedValue(undefined);
  const save = async (...choices: string[]) => {
    for (const choice of ["Appearance", ...choices, "Back", "Save"]) select.mockResolvedValueOnce(choice);
    await runner.getCommand("transcript-ui")!.handler("settings", ctx);
  };
  const tool = f.mode.chatContainer.children.find(child => child instanceof ToolExecutionComponent);
  if (!(tool instanceof ToolExecutionComponent)) throw new Error("Missing Bash tool");
  tool.setExpanded(true);
  const heading = () => tool.render(100).find(line => stripTerminalSequences(line).includes(command))!;
  const error = (text: string) => ctx.ui.theme.fg("error", text);
  const expanded = tool.render(100);
  expect(expanded.map(stripTerminalSequences).join("\n")).toContain("NATIVE ERROR BODY");
  const original = heading();
  expect(original).toContain(error(`▾ ${ctx.ui.theme.bold("Ran")} ${command}`));

  await save("Error highlight: Style default", "Custom");
  await save("Tool row style: Preset (Classic)", "Claude-like");
  expect(heading()).toContain(error(ctx.ui.theme.bold("Bash")) + error(`(${command})`));
  const file = join(f.directory, "transcript-settings.json");
  const settings = () => readFile(file, "utf8").then(data => selectedProfile(parseSettingsDocument(JSON.parse(data))).settings.display);
  expect(await settings()).toMatchObject({toolRowStyle: "claude", toolFailureEmphasis: FAILURE_HIGHLIGHT_PARTS});

  await save("Error highlight: Custom", "Style default");
  expect(heading()).toContain(error("⏺"));
  expect(heading()).toContain(error(ctx.ui.theme.bold("Bash")));
  expect((await settings()).toolFailureEmphasis).toBeUndefined();

  await save("Tool caption format: Follow style (Call)", "Activity");
  expect(stripTerminalSequences(heading())).toBe(`⏺ Ran ${command}`);
  expect(await settings()).toMatchObject({toolCaptionFormat: "activity", toolRowStyle: "claude"});
  await save("Tool caption format: Activity", "Follow style (Call)");
  expect(stripTerminalSequences(heading())).toBe(`⏺ Bash(${command})`);

  await save("Tool row style: Claude-like", "Codex-like");
  expect(heading()).toContain(error("•"));
  expect(heading()).toContain(error(ctx.ui.theme.bold("Ran")));
  expect(heading()).not.toBe(original);
  await save("Tool row style: Codex-like", "Preset (Classic)");
  expect(heading()).toBe(original);

  await save("Error highlight: Style default", "Custom", "Tool name: On", "Off", "Arguments: On", "Off");
  expect(heading()).toContain(error("▾"));
  expect(heading()).not.toContain(error(ctx.ui.theme.bold("Ran")));
  expect(heading()).not.toEqual(original);
  expect(stripTerminalSequences(heading())).toBe(`▾ Ran ${command}`);
  expect(tool.render(100).slice(2)).toEqual(expanded.slice(2));
  expect(f.mode.chatContainer.children).toContain(tool);
});

it("saves independent message fill and spacing choices and preserves mounted tool disclosure", async () => {
  const f = await compactionFixture({extraTools: ["bash"]});
  f.checkpoint("CHECKPOINT BODY");
  f.manager.appendMessage({role: "user", timestamp: 0, content: "User card"});
  f.manager.appendMessage({role: "assistant", timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse", content: [
      {type: "text", text: "Assistant prose"},
      {type: "toolCall", id: "shell", name: "bash", arguments: {command: "printf tool-output"}},
    ]});
  f.manager.appendMessage({role: "toolResult", toolCallId: "shell", toolName: "bash", timestamp: 2, isError: false,
    content: [{type: "text", text: "FIRST OUTPUT\n\nLAST OUTPUT"}]});
  f.draw();

  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const select = vi.spyOn(ctx.ui, "select");
  vi.spyOn(ctx.ui, "custom").mockResolvedValue(undefined);
  const save = async (...choices: string[]) => {
    for (const choice of ["Appearance", ...choices, "Back", "Save"]) select.mockResolvedValueOnce(choice);
    await runner.getCommand("transcript-ui")!.handler("settings", ctx);
  };
  const findUser = () => f.mode.chatContainer.children.find(child => child instanceof UserMessageComponent)!;
  const findTool = () => f.mode.chatContainer.children.find((child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent)!;
  const paintedUser = () => findUser().render(100);
  const between = (rows: readonly string[], left: string, right: string) => {
    const start = rows.findIndex(row => row.includes(left)), end = rows.findIndex(row => row.includes(right));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return rows.slice(start + 1, end);
  };
  const tool = findTool();
  tool.setExpanded(true);
  expect(paintedUser()).toHaveLength(3);
  expect(paintedUser()[1]).toContain(ctx.ui.theme.getBgAnsi("userMessageBg"));
  const nativeBody = tool.render(100).slice(2);
  const file = join(f.directory, "transcript-settings.json");
  const settings = () => readFile(file, "utf8").then(data => selectedProfile(parseSettingsDocument(JSON.parse(data))).settings.display);
  const normal = f.lines();
  expect(between(normal, "User card", "Assistant prose")).toEqual(["", ""]);

  await save("User message background: Preset (Theme color)", "None", "User message padding: Preset (Padded)", "None",
    "Block spacing: Preset (Normal)", "Compact", "Tool output spacing: Preset (Native gap)", "Native gap");
  expect(await settings()).toMatchObject({userMessageBackground: "none", userMessagePadding: "flush",
    blockSpacing: "compact", toolOutputSpacing: "native"});
  expect(paintedUser()).toHaveLength(1);
  expect(paintedUser()[0]).not.toContain(ctx.ui.theme.getBgAnsi("userMessageBg"));
  const compact = f.lines();
  expect(between(compact, "Compacted from", "User card")).toEqual([]);
  expect(between(compact, "User card", "Assistant prose")).toEqual([]);
  expect(between(compact, "Assistant prose", "Ran printf")).toEqual([]);
  expect(compact).not.toHaveLength(normal.length);
  expect(tool.render(100).slice(1)).toEqual(nativeBody);

  await save("Transcript appearance: Classic", "Codex-like");
  expect(findTool()).toBe(tool);
  expect(paintedUser().map(stripTerminalSequences)[0]).toMatch(/^› User card/);
  expect(paintedUser()[0]).not.toContain(ctx.ui.theme.getBgAnsi("toolPendingBg"));
  expect(tool.render(100).slice(1)).toEqual(nativeBody);

  await runner.emit({type: "session_start", reason: "reload"});
  f.draw();
  expect(await settings()).toMatchObject({messageAppearance: "codex", userMessageBackground: "none",
    userMessagePadding: "flush", blockSpacing: "compact", toolOutputSpacing: "native"});
  expect(paintedUser()).toHaveLength(1);
  expect(between(f.lines(), "User card", "Assistant prose")).toEqual([]);
});

it("retains old preset values and rejects unknown appearances instead of silently substituting one", () => {
  const settings = defaultSettings();
  expect(resolveAppearance(parseSettings({...settings, display: {messageAppearance: "pi"}}).display))
    .toEqual(resolveAppearance(settings.display));
  expect(() => parseSettings({ ...settings, display: { ...settings.display, messageAppearance: "custom" } })).toThrow(/appearance/i);
  expect(() => parseSettings({ ...settings, display: { ...settings.display, toolRowStyle: "custom" } })).toThrow(/tool row style/i);
  expect(() => parseSettings({...settings, display: {...settings.display, toolFailureEmphasis: "red"}})).toThrow(/tool failure emphasis/i);
});
