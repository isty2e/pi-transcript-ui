import { expect, it, vi } from "vitest";
import { open, rename } from "node:fs/promises";
import { join } from "node:path";
import { defaultSettings, selectedProfile, singleProfileSettings, SettingsFile } from "../../src/settings.js";
import { compactionFixture } from "./fixtures/compaction.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename)};
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

it.each(["cancelled", "saved", "failed"] as const)("reports a %s profile write after Pi replaces the session", async result => {
  const shutdown = deferred(), release = deferred();
  const ordering: string[] = [];
  const f = await compactionFixture({
    beforeProduct: [pi => { pi.on("session_shutdown", event => { if (event.reason === "new") shutdown.resolve(); }); }],
    afterProduct: [pi => { pi.on("session_shutdown", event => { if (event.reason === "new") ordering.push("retired"); }); }],
  });
  const file = new SettingsFile(join(f.directory, "transcript-settings.json"));
  const original = singleProfileSettings();
  const trial = defaultSettings();
  trial.display.messageAppearance = "claude";
  await file.save({...original, profiles: [...original.profiles, {id: "trial", name: "Claude Trial", settings: trial}]}, undefined);

  const disk = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let reads = 0;
  let writePaused = false;
  const pauseWrite = async () => { writePaused = true; await release.promise; };
  vi.mocked(open).mockImplementation(async (...args) => {
    if (result === "cancelled" && args[0] === file.path && ++reads === 2) await pauseWrite();
    return disk.open(...args);
  });
  vi.mocked(rename).mockImplementation(async (source, destination) => {
    if (destination !== file.path) return disk.rename(source, destination);
    await pauseWrite();
    try {
      if (result === "failed") throw new Error("Fixture rename failed");
      await disk.rename(source, destination);
    } finally { ordering.push("swap settled"); }
  });

  const old = f.owner.session, runner = old.extensionRunner, ctx = runner.createCommandContext();
  vi.spyOn(ctx.ui, "select").mockResolvedValueOnce("Profile: Default…").mockResolvedValueOnce("Use Claude Trial");
  const outgoingNotifications = vi.spyOn(ctx.ui, "notify");
  const command = runner.getCommand("transcript-ui")!;
  const editing = command.handler("settings", ctx);
  let replacing: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(writePaused).toBe(true));
    let replacementFinished = false;
    replacing = f.owner.newSession().then(outcome => { replacementFinished = true; return outcome; });
    if (result === "cancelled") {
      await vi.waitFor(() => expect(replacementFinished).toBe(true));
      expect(ordering).toEqual(["retired"]);
    } else {
      await shutdown.promise;
      release.resolve();
      await replacing;
      expect(ordering).toEqual(["swap settled", "retired"]);
    }

    const notices = f.lines();
    const notice = result === "cancelled" ? /Settings not saved: the session changed/
      : result === "saved" ? /Transcript UI settings saved\./ : /Settings unchanged: Error: Fixture rename failed/;
    expect(notices.filter(line => notice.test(line))).toHaveLength(1);
    expect(f.owner.session).not.toBe(old);
    await command.handler("settings", ctx);
    expect(outgoingNotifications).not.toHaveBeenCalled();
    expect(selectedProfile((await file.load()).document).name).toBe(result === "saved" ? "Claude Trial" : "Default");

    const activeRunner = f.owner.session.extensionRunner, activeContext = activeRunner.createCommandContext();
    const choose = vi.spyOn(activeContext.ui, "select").mockResolvedValue("Cancel");
    await activeRunner.getCommand("transcript-ui")!.handler("settings", activeContext);
    expect(choose.mock.calls[0]?.[1][0]).toBe(result === "saved" ? "Profile: Claude Trial…" : "Profile: Default…");

    if (result === "cancelled") {
      await f.owner.newSession();
      expect(f.lines().some(line => notice.test(line))).toBe(false);
    }
  } finally {
    release.resolve();
    await Promise.all([editing, replacing]);
    vi.mocked(open).mockImplementation(disk.open);
    vi.mocked(rename).mockImplementation(disk.rename);
  }
});
