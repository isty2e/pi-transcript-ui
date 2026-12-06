import { expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { selectedProfile, defaultSettings, singleProfileSettings, SettingsFile } from "../../src/settings.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";

it("previews an unsaved profile in Pi's Appearance component, applies it, and restores Default", async () => {
  const f = await compactionFixture({extraTools: ["bash"]});
  f.manager.appendMessage({role: "user", content: [{type: "text", text: "Run the fixture tests"}], timestamp: 0});
  f.manager.appendMessage({role: "assistant", timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse",
    content: [{type: "toolCall", id: "test", name: "bash", arguments: {command: "npm test"}}]});
  f.manager.appendMessage({role: "toolResult", toolCallId: "test", toolName: "bash", timestamp: 2,
    isError: true, content: [{type: "text", text: "Fixture failed"}]});
  f.draw();
  const original = f.lines();
  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const file = new SettingsFile(join(f.directory, "transcript-settings.json"));
  const command = runner.getCommand("transcript-ui")!;
  const notices = vi.spyOn(ctx.ui, "notify").mockImplementation(() => {});
  const choices = ["Appearance", "Save as new profile…"];
  vi.spyOn(ctx.ui, "select").mockImplementation(async (_title, items) => {
    const choice = choices.shift();
    expect(items).toContain(choice);
    return choice;
  });
  vi.spyOn(ctx.ui, "input").mockResolvedValue("Claude Trial");

  const editing = command.handler("settings", ctx);
  const component = await vi.waitFor(() => {
    const focused = f.mode.ui.getFocusedComponent();
    expect(focused?.render(100).map(stripTerminalSequences)).toContain("Preview");
    return focused!;
  });
  const keys = ["\x1b[D", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[C", "\x1b[B", "\x1b[B"];
  const failedRow = (width: number) => component.render(width).find(line => stripTerminalSequences(line).startsWith("⏺ Bash(npm test)"))!;
  try {
    for (const key of keys) component.handleInput?.(key);
    const sample = failedRow(100);
    const red = (text: string) => ctx.ui.theme.fg("error", text);
    expect(sample).toContain(red("⏺"));
    expect(sample).toContain(red(ctx.ui.theme.bold("Bash")));
    expect(sample).not.toContain(red("— error"));
    expect(stripTerminalSequences(sample)).toBe("⏺ Bash(npm test)");
    const height = f.terminal.rows;
    f.terminal.rows = 12;
    const compact = component.render(38);
    f.terminal.rows = height;
    expect(compact.every(line => visibleWidth(line) <= 38)).toBe(true);
    expect(compact.map(stripTerminalSequences)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^→\s+Tool name\s+\[x\]$/), "Preview", "⏺ Bash(npm test)",
    ]));
    expect(f.lines()).toEqual(original);
    await expect(readFile(file.path)).rejects.toMatchObject({code: "ENOENT"});
  } finally {
    component.handleInput?.("\x1b");
    await editing;
  }

  expect(f.lines()).toContain("⏺ Bash(npm test)");
  const saved = await file.load();
  expect(selectedProfile(saved.document)).toMatchObject({name: "Claude Trial",
    settings: {display: {toolFailureEmphasis: ["icon", "name"]}}});
  choices.push("Profile: Claude Trial…", "Use Default");
  await command.handler("settings", ctx);
  expect(choices).toEqual([]);
  expect(f.lines()).toEqual(original);
  const restored = await file.load();
  expect(selectedProfile(restored.document).name).toBe("Default");
  expect(restored.document.profiles).toEqual(saved.document.profiles);
  expect(notices.mock.calls.every(([, level]) => level !== "error")).toBe(true);
});

it.each(["claude", "codex"] as const)("renders the %s group preview like the live transcript", async appearance => {
  const f = await compactionFixture({extraTools: ["grep", "read"]});
  const settings = defaultSettings();
  settings.display.messageAppearance = appearance;
  settings.display.rowMaxWidth = 28;
  const file = new SettingsFile(join(f.directory, "transcript-settings.json"));
  await file.save(singleProfileSettings(settings), undefined);
  await f.owner.newSession();

  const calls = [
    {type: "toolCall" as const, id: "g", name: "grep", arguments: {pattern: "test"}},
    {type: "toolCall" as const, id: "r1", name: "read", arguments: {path: "/src/tools.ts"}},
    {type: "toolCall" as const, id: "r2", name: "read", arguments: {path: "/tests/tools.test.ts"}},
  ];
  f.manager.appendMessage({role: "assistant", timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse", content: calls});
  for (const call of calls) f.manager.appendMessage({role: "toolResult", toolCallId: call.id, toolName: call.name,
    timestamp: 2, isError: false, content: []});
  f.draw();

  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const theme = ctx.ui.theme;
  const live = f.mode.chatContainer.render(100);
  const caption = appearance === "claude" ? "1 search, 2 reads" : 'Searched "test" · Read';
  const start = live.findIndex(line => stripTerminalSequences(line).includes(caption));
  expect(start).toBeGreaterThanOrEqual(0);
  const group = live.slice(start, start + (appearance === "codex" ? 4 : 1));
  if (appearance === "claude") expect(group[0]).toContain(theme.getFgAnsi("thinkingText"));
  else expect(group.map(stripTerminalSequences).slice(1)).toEqual([
    expect.stringMatching(/^  └ Searched .*test/), "    Read /src/tools.ts", expect.stringMatching(/^    Read .*tools\.test\.ts/),
  ]);

  vi.spyOn(ctx.ui, "select").mockResolvedValueOnce("Appearance").mockResolvedValueOnce("Cancel");
  const editing = runner.getCommand("transcript-ui")!.handler("settings", ctx);
  const component = await vi.waitFor(() => {
    const focused = f.mode.ui.getFocusedComponent();
    expect(focused?.render(100).map(stripTerminalSequences)).toContain("Preview");
    return focused!;
  });
  try {
    const preview = component.render(100);
    const index = preview.findIndex(line => stripTerminalSequences(line).includes(caption));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(preview.slice(index, index + group.length)).toEqual(group);
  } finally {
    component.handleInput?.("\x1b");
    await editing;
  }
});
