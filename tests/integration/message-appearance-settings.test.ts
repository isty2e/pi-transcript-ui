import { expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { defaultSettings, parseSettings } from "../../src/settings.js";
import { resolveAppearance } from "../../src/transcript-appearance.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";

it("applies the same saved appearance to messages and groups without refolding open tools", async () => {
  const f = await compactionFixture({ extraTools: ["grep", "read", "bash"] });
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
  const file = join(f.directory, "transcript-settings.json");

  const edit = async (setting: "Transcript appearance" | "Tool row style", before: string, after: string, action: "Save" | "Cancel") => {
    for (const choice of ["Display", `${setting}: ${before}`, after, "Back", action]) select.mockResolvedValueOnce(choice);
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
  click(lines, line => /^▸ Explored 3 /.test(line));
  const members = () => f.lines().filter(line => /first\.txt|second\.txt/.test(line));
  const openMembers = members();
  expect(openMembers).toHaveLength(2);

  await change("Classic", "Codex-like");
  expect(f.lines()).toContain("› Compare the saved files");
  const codexMembers = openMembers.map(line => line.replace("▸ ", "• "));
  expect(members()).toEqual(codexMembers);
  click(f.lines(), line => /^▾ Explored 3 /.test(line));
  const folded = f.lines();
  expect(folded.some(line => /^• Explored 3 /.test(line))).toBe(true);
  expect(folded).toContain('  └ Search "TODO"');
  expect(folded).toContain("    Read /fixture/first.txt");
  expect(folded).toContain("    Read /fixture/second.txt");
  expect(folded).not.toContain("FOLLOWING TOOL BODY");
  click(folded, line => line.startsWith("• Ran echo AFTER"));
  expect(f.lines().some(line => line.includes("FOLLOWING TOOL BODY"))).toBe(true);
  click(f.lines(), line => line === "    Read /fixture/second.txt");
  expect(members()).toEqual(codexMembers);

  // An explicit choice matching the current preset stays explicit after a later preset change.
  await style("Follow preset", "Codex-like");
  expect(select).toHaveBeenCalledWith("Tool row style", ["Follow preset", "Classic", "Codex-like", "Claude-like"]);
  expect(f.lines().some(line => line.includes("FOLLOWING TOOL BODY"))).toBe(true);
  const saved = await readFile(file, "utf8");
  expect(parseSettings(JSON.parse(saved)).display).toMatchObject({messageAppearance: "codex", toolRowStyle: "codex"});

  await change("Codex-like", "Claude-like", "Cancel");
  expect(await readFile(file, "utf8")).toBe(saved);
  expect(f.lines()).toContain("› Compare the saved files");

  await runner.emit({ type: "session_start", reason: "reload" });
  f.draw();
  expect(f.lines()).toContain("› Compare the saved files");

  await change("Codex-like", "Claude-like");
  expect(f.lines()).toContain("❯ Compare the saved files");
  expect(f.lines().some(line => /^(?: {2}|▾ )Searched for 1 pattern, read 2 files \(2 lines\)$/.test(line))).toBe(true);
  const followingCodex = (line: string) => /^[•▾] Ran echo AFTER/.test(line);
  expect(f.lines().some(followingCodex)).toBe(true);
  await style("Codex-like", "Classic", "Cancel");
  expect(f.lines().some(followingCodex)).toBe(true);
  const bodyVisible = () => f.lines().some(line => line.includes("FOLLOWING TOOL BODY"));
  if (!bodyVisible()) click(f.lines(), followingCodex);
  expect(bodyVisible()).toBe(true);
  await style("Codex-like", "Follow preset");
  expect(bodyVisible()).toBe(true);
  expect(f.lines().some(line => line.startsWith("⏺ Bash(echo AFTER)"))).toBe(true);
  expect(parseSettings(JSON.parse(await readFile(file, "utf8"))).display.toolRowStyle).toBeUndefined();

  const failed = f.mode.chatContainer.children.find(child => child instanceof ToolExecutionComponent && Reflect.get(child, "toolCallId") === "second");
  if (!(failed instanceof ToolExecutionComponent)) throw new Error("Missing second read");
  failed.updateResult({ content: [{ type: "text", text: "Could not read the second file" }], isError: true });
  const failure = ctx.ui.theme.fg("error", "1 failed");
  const muted = ctx.ui.theme.getFgAnsi("thinkingText");
  expect(f.mode.chatContainer.render(100).some(line => line.includes(failure + muted + " (partial "))).toBe(true);

  await change("Claude-like", "Classic");
  expect(f.lines()).toContain(nativeUser);
  expect(parseSettings(JSON.parse(await readFile(file, "utf8"))).display).toEqual(defaultSettings().display);
});

it("retains old preset values and rejects unknown appearances instead of silently substituting one", () => {
  const settings = defaultSettings();
  expect(resolveAppearance(parseSettings({...settings, display: {messageAppearance: "pi"}}).display))
    .toEqual(resolveAppearance(settings.display));
  expect(() => parseSettings({ ...settings, display: { ...settings.display, messageAppearance: "custom" } })).toThrow(/appearance/i);
  expect(() => parseSettings({ ...settings, display: { ...settings.display, toolRowStyle: "custom" } })).toThrow(/tool row style/i);
});
