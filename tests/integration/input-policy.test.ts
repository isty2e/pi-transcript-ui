import { expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, type Component } from "@earendil-works/pi-tui";
import type { ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import transcriptUi from "../../src/index.js";

it("opens the same navigator from the command and shortcut in regular Pi", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcript-input-policy-"));
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", join(dir, "settings.json"));
  const events = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }>();
  const shortcuts = new Map<string, { handler(ctx: ExtensionContext): Promise<void> }>();
  const root = new Container(); root.addChild(new Container());
  const ui = {
    theme: { bold: (s: string) => s, fg: (_k: string, s: string) => s },
    notify: vi.fn(), custom: vi.fn(async () => undefined), setToolsExpanded: vi.fn(),
    setWidget: (_key: string, factory?: (tui: unknown) => Component) => factory?.({ children: root.children, requestRender: vi.fn() }),
  };
  const ctx = { mode: "tui", hasUI: true, ui, sessionManager: { getBranch: () => [] } } as unknown as ExtensionCommandContext;
  try {
    transcriptUi({
      on: (name: string, handler: (event: never, ctx: ExtensionContext) => unknown) => events.set(name, handler),
      registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }) => commands.set(name, command),
      registerShortcut: (key: string, shortcut: { handler(ctx: ExtensionContext): Promise<void> }) => shortcuts.set(key, shortcut),
    } as never);
    await events.get("session_start")!({} as never, ctx);
    const command = () => commands.get("transcript-ui")!.handler("tools", ctx);
    const shortcut = () => shortcuts.get("ctrl+shift+o")!.handler(ctx);
    await command();
    expect(ui.custom).toHaveBeenCalledOnce();
    await shortcut();
    expect(ui.custom).toHaveBeenCalledTimes(2);
    expect(ui.notify).not.toHaveBeenCalled();
    expect(ui.setToolsExpanded).not.toHaveBeenCalled();
  } finally {
    await events.get("session_shutdown")?.({} as never, ctx);
    vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true });
  }
});
