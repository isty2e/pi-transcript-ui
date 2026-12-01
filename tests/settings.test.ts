import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GROUP_BARRIER } from "../src/adjacent-runs.js";
import { groupingPolicy } from "../src/grouping-policy.js";
import { defaultSettings, parseSettings, SettingsFile } from "../src/settings.js";
import { editSettings } from "../src/settings-ui.js";
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function file() { const dir = await mkdtemp(join(tmpdir(), "transcript-settings-")); dirs.push(dir); return new SettingsFile(join(dir, "settings.json")); }
it("uses defaults without creating a file, then atomically saves and reloads", async () => {
  const store = await file();
  const { settings, original } = await store.load();
  expect(original).toBeUndefined();
  await expect(readFile(store.path)).rejects.toMatchObject({ code: "ENOENT" });
  settings.grouping.exploration = ["mcp_docs", "__proto__", "server/tool,with space"];
  await store.save(settings, original);
  expect((await store.load()).settings).toEqual(settings);
  const {select: role} = groupingPolicy(settings.grouping);
  expect(role("read", "read")).toBe(GROUP_BARRIER);
  for (const toolName of settings.grouping.exploration) expect(role(toolName, undefined)).toBe("exploration");
});
it("loads old positive-only settings without rewriting intent limits or saved bytes", async () => {
  const store = await file();
  const old = defaultSettings(); delete old.grouping.standalone; old.intent.maxLength = 96;
  const bytes = JSON.stringify(old); await writeFile(store.path, bytes);
  const loaded = await store.load();
  expect(loaded.settings.grouping.standalone).toEqual([]);
  expect(loaded.settings.intent.maxLength).toBe(96);
  expect(await readFile(store.path, "utf8")).toBe(bytes);
});
it("defaults missing tool duration to on without rewriting old settings, then preserves explicit off", async () => {
  const store = await file();
  const { toolDuration: _omitted, ...display } = defaultSettings().display;
  const bytes = JSON.stringify({ ...defaultSettings(), display });
  await writeFile(store.path, bytes);

  const loaded = await store.load();
  expect(loaded.settings.display.toolDuration).toBe(true);
  expect(await readFile(store.path, "utf8")).toBe(bytes);

  loaded.settings.display.toolDuration = false;
  await store.save(loaded.settings, loaded.original);
  expect((await store.load()).settings.display.toolDuration).toBe(false);
});
it.each([undefined, null, "false", "true", 0, 1, {}, []])("rejects a non-boolean tool duration setting: %j", toolDuration => {
  const settings = defaultSettings();
  expect(() => parseSettings({ ...settings, display: { ...settings.display, toolDuration } })).toThrow();
});
it("defaults missing codemode to items without rewriting old bytes, then persists explicit native", async () => {
  const store = await file();
  const { codemode: _omitted, ...display } = defaultSettings().display;
  const bytes = JSON.stringify({ ...defaultSettings(), display });
  await writeFile(store.path, bytes);
  const loaded = await store.load();
  expect(loaded.settings.display.codemode).toBe("items");
  expect(await readFile(store.path, "utf8")).toBe(bytes);

  loaded.settings.display.codemode = "native";
  await store.save(loaded.settings, loaded.original);
  expect((await store.load()).settings.display.codemode).toBe("native");
});
it("persists flat codemode independently of grouping and other display settings", async () => {
  const store = await file();
  const loaded = await store.load();
  const settings = { ...loaded.settings, display: { ...loaded.settings.display, codemode: "flat" as const } };
  await store.save(settings, loaded.original);
  expect((await store.load()).settings).toEqual(settings);
  expect(parseSettings(JSON.parse(await readFile(store.path, "utf8")))).toEqual(settings);
});
it.each([undefined, null, true, 0, {}, [], "original", "auto"])("rejects an invalid codemode setting: %j", codemode => {
  expect(() => parseSettings({ ...defaultSettings(), display: { codemode } })).toThrow();
});
it("saves explicit custom auto-group exclusions, reloads them and cancels without writes", async () => {
  const store = await file();
  const ui = { custom: vi.fn(), select: vi.fn().mockResolvedValueOnce("Grouping").mockResolvedValueOnce("Standalone tools (0)").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel"), editor: vi.fn().mockResolvedValue("custom_write"), input: vi.fn(), notify: vi.fn() };
  expect(await editSettings(ui, store)).toBeUndefined();
  expect((await store.load()).original).toBeUndefined();
  ui.select.mockResolvedValueOnce("Grouping").mockResolvedValueOnce("Standalone tools (0)").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
  const saved = await editSettings(ui, store);
  expect(saved?.grouping.standalone).toEqual(["custom_write"]);
  expect((await store.load()).settings).toEqual(saved);
  expect(groupingPolicy((await store.load()).settings.grouping).select("custom_write", "write")).toBe(GROUP_BARRIER);
  const bytes = await readFile(store.path, "utf8");
  ui.select.mockResolvedValueOnce("Grouping").mockResolvedValueOnce("Standalone tools (1)").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel");
  ui.editor.mockResolvedValueOnce("");
  await editSettings(ui, store);
  expect(await readFile(store.path, "utf8")).toBe(bytes);
});
it("rejects standalone overlaps with either family", () => {
  for (const name of ["read", "write"]) {
    const settings = defaultSettings(); settings.grouping.standalone = [name];
    expect(() => parseSettings(settings)).toThrow("both");
  }
});
it.each([
  {style: "custom"},
  {style: null},
  {rules: {}},
  {rules: [{tools: ["write"]}]},
  {rules: [{matchAny: {}}]},
  {rules: [{matchAny: {tools: [], operations: []}}]},
  {rules: [{matchAny: {operations: ["toString"]}}]},
  {rules: [{matchAny: {tools: ["\n"]}}]},
  {rules: [{matchAny: {tools: ["write"], except: ["edit"]}}]},
])("rejects malformed grouping settings: %j", grouping => {
  const defaults = defaultSettings();
  expect(() => parseSettings({...defaults, grouping: {...defaults.grouping, ...grouping}})).toThrow();
});
it("keeps a default-style Save readable without any new grouping keys", async () => {
  const store = await file(), defaults = defaultSettings();
  const existing = {...defaults, grouping: {...defaults.grouping, style: "related", rules: []}};
  await writeFile(store.path, JSON.stringify(existing));
  const loaded = await store.load();
  loaded.settings.intent.enabled = false;
  await store.save(loaded.settings, loaded.original);
  const saved = JSON.parse(await readFile(store.path, "utf8"));
  expect(saved.grouping).toEqual(defaults.grouping);
  expect(saved.intent.enabled).toBe(false);
});
it("preserves ordered rules while disabled and preserves an empty rules-only style", async () => {
  const store = await file();
  const settings = defaultSettings();
  const rules = [{matchAny: {tools: ["bash"]}}, {matchAny: {operations: ["file-change"]}}] as const;
  settings.grouping.style = "none";
  settings.grouping.rules = rules;
  await store.save(settings, undefined);
  const loaded = await store.load();
  expect(loaded.settings.grouping.rules).toEqual(rules);
  expect(groupingPolicy(loaded.settings.grouping).select("bash", "run")).toBe(GROUP_BARRIER);

  const empty = {...loaded.settings, grouping: {...loaded.settings.grouping, style: "rules-only" as const, rules: []}};
  await store.save(empty, loaded.original);
  const reloaded = await store.load();
  expect(reloaded.settings.grouping.style).toBe("rules-only");
  expect(groupingPolicy(reloaded.settings.grouping).select("read", "read")).toBe(GROUP_BARRIER);
});

it("saves only supplied heading overrides and normalizes their surrounding space", async () => {
  const store = await file(), settings = defaultSettings();
  settings.grouping.rules = [
    {matchAny: {tools: ["bash"]}, heading: {completed: "  Checked  "}},
    {matchAny: {operations: ["read"]}, heading: {}},
  ];
  await store.save(settings, undefined);
  expect((await store.load()).settings.grouping.rules).toEqual([
    {matchAny: {tools: ["bash"]}, heading: {completed: "Checked"}},
    {matchAny: {operations: ["read"]}},
  ]);
});

it.each([
  {completed: ""}, {completed: 1}, {completed: "done\nnow"}, {completed: "late\u2028result"},
  {completed: "x".repeat(49)}, {pending: "Soon"}, null, [],
])("rejects invalid heading overrides: %j", heading => {
  const defaults = defaultSettings();
  const rules = [{matchAny: {tools: ["bash"]}, heading}];
  expect(() => parseSettings({...defaults, grouping: {...defaults.grouping, rules}})).toThrow(/heading/);
});
it("rejects overlapping lists, malformed settings and unrecognized keys", () => {
  const defaults = defaultSettings();
  expect(() => parseSettings({ ...defaults, grouping: { exploration: ["same"], mutation: ["same"] } })).toThrow("both");
  expect(parseSettings({ ...defaults, intent: { ...defaults.intent, maxLength: 257 } }).intent.maxLength).toBe(256);
  expect(parseSettings({ ...defaults, intent: { ...defaults.intent, maxLength: 1 } }).intent.maxLength).toBe(16);
  expect(() => parseSettings({ ...defaults, intent: { ...defaults.intent, maxLength: 3.5 } })).toThrow();
  expect(() => parseSettings({ ...defaults, typo: true })).toThrow();
});
it("does not overwrite corrupt files or a concurrent external edit", async () => {
  const store = await file();
  await writeFile(store.path, "broken json");
  await expect(store.load()).rejects.toThrow();
  await expect(store.save(defaultSettings(), undefined)).rejects.toThrow("changed");
  expect(await readFile(store.path, "utf8")).toBe("broken json");
});
it("UI cancellation writes nothing; Save commits and returns the edited draft", async () => {
  const store = await file();
  const ui = { custom: vi.fn(), select: vi.fn().mockResolvedValueOnce("Intent").mockResolvedValueOnce("Intent: on").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel"), editor: vi.fn(), input: vi.fn(), notify: vi.fn() };
  expect(await editSettings(ui, store)).toBeUndefined();
  expect((await store.load()).original).toBeUndefined();
  ui.select.mockResolvedValueOnce("Grouping").mockResolvedValueOnce("Exploration tools (4)").mockResolvedValueOnce("Back")
    .mockResolvedValueOnce("Intent").mockResolvedValueOnce("Intent: on").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
  ui.editor.mockResolvedValueOnce("mcp_docs\nread");
  const updated = await editSettings(ui, store);
  expect(updated?.intent.enabled).toBe(false);
  expect(updated?.grouping.exploration).toEqual(["mcp_docs", "read"]);
  expect((await store.load()).settings).toEqual(updated);
});
