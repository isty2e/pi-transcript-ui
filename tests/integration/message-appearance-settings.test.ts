import { expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultSettings, parseSettings } from "../../src/settings.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";

it("applies and restores a saved message appearance without refolding an open tool group", async () => {
  const f = await compactionFixture({ extraTools: ["read"] });
  f.manager.appendMessage({ role: "user", content: [{ type: "text", text: "Compare the saved files" }], timestamp: 0 });
  f.manager.appendMessage({ role: "assistant", timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse", content: ["first", "second"].map(id => ({
      type: "toolCall", id, name: "read", arguments: { path: id + ".txt" },
    })) });
  for (const id of ["first", "second"]) f.manager.appendMessage({ role: "toolResult", toolCallId: id,
    toolName: "read", timestamp: 2, isError: false, content: [{ type: "text", text: id }] });
  f.draw();

  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const command = runner.getCommand("transcript-ui")!;
  const select = vi.spyOn(ctx.ui, "select");
  const file = join(f.directory, "transcript-settings.json");

  const change = async (before: string, after: string, action: "Save" | "Cancel") => {
    for (const choice of ["Display", "Message appearance: " + before, after, "Back", action]) select.mockResolvedValueOnce(choice);
    await command.handler("settings", ctx);
  };
  const lines = f.lines();
  const nativeUser = lines.find(line => line.includes("Compare the saved files"));
  const y = lines.findIndex(line => /^▸ Read 2 /.test(line));
  expect(y).toBeGreaterThanOrEqual(0);
  expect(f.mode.chatContainer.handleMouse({ type: "click", button: "left", x: 0, y, width: 100, height: lines.length,
    screenX: 0, screenY: y, shift: false, alt: false, ctrl: false })?.handled).toBe(true);
  const members = () => f.lines().filter(line => /first\.txt|second\.txt/.test(line));
  const openMembers = members();
  expect(openMembers).toHaveLength(2);

  await change("Pi", "Codex-like", "Save");
  expect(f.lines()).toContain("› Compare the saved files");
  expect(members()).toEqual(openMembers);
  const saved = await readFile(file, "utf8");
  expect(parseSettings(JSON.parse(saved)).display.messageAppearance).toBe("codex");

  await change("Codex-like", "Claude-like", "Cancel");
  expect(await readFile(file, "utf8")).toBe(saved);
  expect(f.lines()).toContain("› Compare the saved files");

  await runner.emit({ type: "session_start", reason: "reload" });
  f.draw();
  expect(f.lines()).toContain("› Compare the saved files");

  await change("Codex-like", "Claude-like", "Save");
  expect(f.lines()).toContain("❯ Compare the saved files");

  await change("Claude-like", "Pi", "Save");
  expect(f.lines()).toContain(nativeUser);
  expect(parseSettings(JSON.parse(await readFile(file, "utf8"))).display).toEqual(defaultSettings().display);
});

it("declines an unrecognized message appearance rather than silently saving a different one", () => {
  const settings = defaultSettings();
  expect(() => parseSettings({ ...settings, display: { ...settings.display, messageAppearance: "custom" } })).toThrow(/appearance/i);
});
