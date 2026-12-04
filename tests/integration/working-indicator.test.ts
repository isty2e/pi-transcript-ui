import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { defaultSettings, selectedProfile, SettingsFile } from "../../src/settings.js";
import { compactionFixture } from "./fixtures/compaction.js";

type Fixture = Awaited<ReturnType<typeof compactionFixture>>;

function workingRow({mode}: Fixture): string | undefined {
  return ["statusContainer", "editor"]
    .flatMap(name => (Reflect.get(mode, name) as Component).render(100))
    .map(line => stripTerminalSequences(line).replace(/^[─ ]+|[─ ]+$/g, ""))
    .find(line => /^\S+ Working\b/.test(line));
}

function settingsCommand(f: Fixture) {
  const runner = f.owner.session.extensionRunner;
  const context = runner.createCommandContext();
  const command = runner.getCommand("transcript-ui")!;
  return { context, open: () => command.handler("settings", context) };
}

function chooseSettings(f: Fixture) {
  const {context, open} = settingsCommand(f);
  const select = vi.spyOn(context.ui, "select");
  vi.spyOn(context.ui, "custom").mockResolvedValue(undefined);
  return async (...choices: string[]) => {
    select.mockImplementation(async (_title, options) => {
      const choice = choices.shift();
      expect(options).toContain(choice);
      return choice;
    });
    await open();
    expect(choices).toEqual([]);
  };
}

async function whileWorking(f: Fixture, check: (idleTimers: number) => Promise<void>): Promise<void> {
  vi.useFakeTimers({toFake: ["setInterval", "clearInterval"]});
  const idleTimers = vi.getTimerCount();
  try {
    try {
      await f.mode.handleEvent({type: "turn_start"});
      await check(idleTimers);
    } finally {
      await f.mode.handleEvent({type: "agent_end", messages: [], willRetry: false});
    }
    expect(workingRow(f)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(idleTimers);
  } finally {
    vi.useRealTimers();
  }
}

it("applies profiles and resets the mounted working indicator without taking over its lifecycle", async () => {
  const f = await compactionFixture();
  const file = new SettingsFile(join(f.directory, "transcript-settings.json"));
  const coding = defaultSettings(), quiet = defaultSettings();
  coding.display.messageAppearance = "codex";
  quiet.display.workingIndicator = "static";
  await file.save({activeProfile: "coding", profiles: [
    {id: "coding", name: "Coding", settings: coding},
    {id: "quiet", name: "Quiet", settings: quiet},
  ]}, undefined);
  await f.owner.newSession();
  const choose = chooseSettings(f);
  expect(workingRow(f)).toBeUndefined();

  await whileWorking(f, async idleTimers => {
    expect(workingRow(f)).toMatch(/^• Working/);
    const text = workingRow(f)!.slice(2);
    vi.advanceTimersByTime(599);
    expect(workingRow(f)).toBe(`• ${text}`);
    vi.advanceTimersByTime(1);
    expect(workingRow(f)).toBe(`◦ ${text}`);

    const original = (await file.load()).original;
    await choose("Appearance", "Working indicator: Preset (Codex-like)", "Static", "Back", "Cancel");
    expect((await file.load()).original).toBe(original);
    expect(workingRow(f)).toBe(`◦ ${text}`);

    await choose("Profile: Coding…", "Use Quiet");
    expect(workingRow(f)).toBe(`● ${text}`);
    expect(vi.getTimerCount()).toBe(idleTimers);
    vi.advanceTimersByTime(1200);
    expect(workingRow(f)).toBe(`● ${text}`);

    await choose("Appearance", "Working indicator: Static", "Pi default", "Back", "Save");
    expect(workingRow(f)).toBe(`⠋ ${text}`);
    await choose("Profile: Quiet…", "Use Coding");
    expect(workingRow(f)).toBe(`• ${text}`);
    expect(vi.getTimerCount()).toBe(idleTimers + 1);
  });
});

it("retains an explicit Pi default across preset changes without writing to the untouched native indicator", async () => {
  const f = await compactionFixture({beforeProduct: [pi => {
    pi.on("session_start", (_event, ctx) => ctx.ui.setWorkingIndicator({frames: ["◆"]}));
  }]});
  const file = new SettingsFile(join(f.directory, "transcript-settings.json"));
  const choose = chooseSettings(f);

  await choose("Appearance", "Working indicator: Preset (Pi default)", "Pi default",
    "Transcript appearance: Classic", "Codex-like", "Back", "Save");
  const saved = await file.load();
  expect(JSON.parse(saved.original!).version).toBe(1);
  expect(selectedProfile(saved.document).settings.display).toMatchObject({messageAppearance: "codex", workingIndicator: "pi"});

  await whileWorking(f, async () => {
    expect(workingRow(f)).toMatch(/^◆ Working/);
    await choose("Appearance", "Working indicator: Pi default", "Preset (Codex-like)", "Back", "Save");
    expect(workingRow(f)).toMatch(/^• Working/);
    expect(selectedProfile((await file.load()).document).settings.display.workingIndicator).toBeUndefined();
  });
});

it("uses the Claude-like preset animation until the user selects a different indicator", async () => {
  const f = await compactionFixture();
  const choose = chooseSettings(f);
  await choose("Appearance", "Transcript appearance: Classic", "Claude-like", "Back", "Save");

  await whileWorking(f, async idleTimers => {
    const initial = workingRow(f)!;
    expect(initial).toMatch(/^✢ Working/);
    vi.advanceTimersByTime(200);
    const animated = workingRow(f)!;
    expect(animated).not.toBe(initial);
    expect(animated.slice(2)).toBe(initial.slice(2));

    await choose("Appearance", "Working indicator: Preset (Claude-like)", "Pi default", "Back", "Save");
    expect(workingRow(f)).toBe("⠋ " + initial.slice(2));
    expect(vi.getTimerCount()).toBe(idleTimers + 1);
  });
});

it("previews a draft working indicator on the Appearance screen without creating a live row", async () => {
  const f = await compactionFixture();
  const {context, open} = settingsCommand(f);
  const select = vi.spyOn(context.ui, "select").mockResolvedValueOnce("Appearance").mockResolvedValueOnce("Cancel");

  const editing = open();
  const component = await vi.waitFor(() => {
    const focused = f.mode.ui.getFocusedComponent();
    expect(focused?.render(100).map(stripTerminalSequences)).toContain("Preview");
    return focused!;
  });
  try {
    component.handleInput?.("\x1b[A");
    const preview = () => component.render(100).map(stripTerminalSequences);
    expect(preview()).toContain("⠋ Working");
    component.handleInput?.("\x1b[D");
    expect(preview()).toContain("● Working");
    expect(workingRow(f)).toBeUndefined();
  } finally {
    component.handleInput?.("\x1b");
    await editing;
  }
  expect(select.mock.calls).toHaveLength(2);
  expect((await new SettingsFile(join(f.directory, "transcript-settings.json")).load()).original).toBeUndefined();
});
