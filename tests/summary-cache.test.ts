import { withPurpose } from "./fixtures/purpose.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMessageComponent, InteractiveMode, ToolExecutionComponent, createBashTool, createReadTool, createEditToolDefinition, initTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { attachTranscriptPresentation } from "../src/wiring.js";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits } from "../src/display.js";
import * as headings from "../src/group-summary.js";
import * as display from "../src/display.js";
import * as reads from "../src/read-body.js";
import * as metrics from "../src/tool-metrics.js";
import * as patch from "../src/patch-request.js";
import * as edits from "../src/edit-delta.js";
import {contentDraw} from "../src/transcript/draw.js";
import {ToolNavigation, type LabelWindow} from "../src/navigation.js";
import {CallHistory} from "../src/transcript/calls.js";
import {CallContracts} from "../src/transcript/rows.js";
import {CallIngress, interpretToolSummary} from "../src/tool-summary.js";
import { nextPresentation } from "./fixtures/chat-presentation.js";
import * as phase from "../src/tool-phase.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); });

function fixture(name: "bash" | "read", count: number, limits: Partial<DisplayLimits> = {}, calls?: CallHistory) {
  initTheme("dark", false);
  const root = new Container(), chat = new Container(); root.addChild(chat);
  const definitions = new Map<string, ReturnType<typeof createBashTool> | ReturnType<typeof createReadTool>>([
    ["bash", createBashTool("/tmp")], ["read", createReadTool("/tmp")],
  ]);
  const lookup = Reflect.get(InteractiveMode.prototype, "getRegisteredToolDefinition");
  const mode = { session: { getToolDefinition: (name: string) => definitions.get(name),
    extensionRunner: { resolveToolRenderers: (_name: string, base: () => unknown) => base() } } };
  const args = Array.from({ length: count }, (_, i) => name === "bash" ? { command: `printf row-${i}` } : { path: `/tmp/file-${i}` });
  const results = args.map(() => ({ content: [{ type: "text" as const, text: "done" }], isError: false, durationMs: 1000 }));
  const tools = args.map((args, i) => {
    const tool = new ToolExecutionComponent(name, `${name}-${i}`, args, {}, lookup.call(mode, name), { requestRender() {} } as never, "/tmp");
    tool.updateResult(results[i]!); chat.addChild(tool); return tool;
  });
  const body = vi.fn<() => void>(), requests = vi.fn<() => void>();
  const nativeRender = tools[0]!.render.bind(tools[0]!);
  tools[0]!.render = width => { body(); return nativeRender(width); };
  let color = 31;
  const purpose = {text: undefined as string | undefined};
  const theme = { bold: (text: string) => text, fg: (_key: string, text: string) => `\x1b[${color}m${text}\x1b[0m` };
  const settings = { ...DEFAULT_DISPLAY_LIMITS, ...limits };
  const detach = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: requests, displayLimits: settings,
    ...(calls ? {calls} : {}), ...(count === 1 && name === "bash" ? withPurpose(purpose) : {}) });
  cleanups.push(detach);
  return { body, requests, detach, chat, args, results, tools, settings, targets: detach.targets, render: (width = 80) => chat.render(width),
    setColor: (next: number) => { color = next; }, setPurpose: (next: string | undefined) => { purpose.text = next; tools[0]!.invalidate(); } };
}

describe("revision-driven summary work", () => {
  it("does not walk the same declaration separately for each file role and alias", () => {
    const keys = vi.fn(Reflect.ownKeys);
    const field = new Proxy({type: "string"}, {ownKeys: keys});
    const schema = {type: "object", properties: {message: field}, required: ["message"]};
    const pass = new CallContracts();
    for (const name of ["other", "alias"]) {
      const {contract} = pass.read(name, schema, false);
      expect(contract.mutation ?? contract.read ?? contract.shape).toBeUndefined();
    }
    expect(keys).toHaveBeenCalledOnce();
  });

  it("captures a shared definition once and compiles each name once per observation", () => {
    const properties = vi.fn(() => ({command: {type: "string"}}));
    const schema = {type: "object", required: ["command"], get properties() { return properties(); }};
    const pass = new CallContracts();
    const bash = pass.read("bash", schema, true);
    expect(bash.contract.conventional?.operation).toBe("run");
    expect(pass.read("other", schema, true).contract.conventional).toBeUndefined();
    expect(pass.read("bash", schema, true).contract).toBe(bash.contract);
    expect(properties).toHaveBeenCalledOnce();

    new CallContracts().read("bash", schema, true);
    expect(properties).toHaveBeenCalledTimes(2);
  });

  it("retains each command target across interleaved fits but replaces an edited request", () => {
    const h = fixture("bash", 2), summarize = vi.spyOn(display, "settledLine");
    h.targets().find(target => target.kind === "group")!.setExpanded(true);
    for (const [i, args] of h.args.entries()) {
      args.command = `echo row-${i}\nfor f in a b; do echo "$f"; done\ngit status`;
      h.tools[i]!.updateArgs(args);
    }
    const fit = (width: number) => h.render(width).map(stripTerminalSequences).join("\n");
    const targets = () => new Set(summarize.mock.calls.map(([input]) => input.display?.target));

    const wide = fit(100);
    expect(wide).toContain("for […] ↵ git status");
    expect(fit(24)).not.toContain("git status");
    h.tools[1]!.updateResult(h.results[1]!);
    expect(fit(100)).toBe(wide);
    expect(targets().size).toBe(2);

    h.args[0]!.command = "echo updated\npwd";
    h.tools[0]!.updateArgs(h.args[0]!);
    expect(fit(92)).toContain("echo updated ↵ pwd");
    expect(targets().size).toBe(3);
  });

  it("reuses settled summaries across unchanged frames and navigator labels", () => {
    const h = fixture("bash", 40), summarize = vi.spyOn(display, "settledLine");
    h.targets().find(target => target.kind === "group")!.setExpanded(true);
    const first = h.render();
    const label = () => h.targets().find(target => target.kind === "item")!.label;
    const fullLabel = label();
    summarize.mockClear();
    for (let i = 0; i < 4; i++) { expect(h.render()).toEqual(first); expect(label()).toBe(fullLabel); }
    expect(summarize.mock.calls.length).toBe(0);

    h.args[3]!.command = "printf changed";
    h.tools[3]!.updateArgs(h.args[3]!);
    expect(h.render().map(stripTerminalSequences).join("\n")).toContain("printf changed");
    expect(summarize.mock.calls.length).toBe(1);
  });

  it("refreshes reused results, independent purpose, mutable theme, widths and settings", () => {
    const h = fixture("bash", 1);
    const initial = h.render();
    h.results[0]!.content[0]!.text = "failed output"; h.results[0]!.isError = true;
    h.tools[0]!.updateResult(h.results[0]!);
    const failed = h.render();
    expect(failed.join("\n")).toContain("\x1b[31m");
    expect(failed).not.toEqual(initial);

    h.setPurpose("Check current output");
    expect(h.render().map(stripTerminalSequences).join("\n")).toContain("Check current output");
    h.setColor(32);
    const recolored = h.render();
    expect(recolored.join("\n")).toContain("\x1b[32m");
    expect(recolored.join("\n")).not.toContain("\x1b[31m");
    expect(h.render(25).every(line => visibleWidth(line) <= 25)).toBe(true);
    expect(h.render()).toEqual(recolored);

    h.setPurpose(undefined);
    h.args[0]!.command = "printf lengthy-argument && printf another-argument";
    h.tools[0]!.updateArgs(h.args[0]!);
    const wide = h.render();
    h.settings.commandMaxWidth = 12;
    expect(h.render()).not.toEqual(wide);
    h.settings.commandMaxWidth = DEFAULT_DISPLAY_LIMITS.commandMaxWidth;
    expect(h.render()).toEqual(wide);
  });

  it("reuses unbound members and updates the changed one on notification", () => {
    const h = fixture("read", 200), summarize = vi.spyOn(metrics, "summaryMetrics"), phases = vi.spyOn(phase, "progress");
    const initial = h.render();
    summarize.mockClear(); phases.mockClear();
    for (let i = 0; i < 3; i++) expect(h.render()).toEqual(initial);
    expect(summarize).not.toHaveBeenCalled();
    expect(phases).not.toHaveBeenCalled();

    h.tools[30]!.updateResult(h.results[30]!, true);
    expect(h.render().map(stripTerminalSequences).join("\n")).toContain("Reading 200 files");
    h.tools[30]!.updateResult(h.results[30]!);
    expect(h.render()).toEqual(initial);
    h.chat.removeChild(h.tools[0]!);
    expect(h.render().map(stripTerminalSequences).join("\n")).toContain("199 files");
  });

  it("does not publish a re-entrant invalidation as an unchanged semantic snapshot", () => {
    const h = fixture("bash", 1), original = display.settledLine, summarize = vi.spyOn(display, "settledLine");
    h.render(); summarize.mockClear();
    h.tools[0]!.invalidate();
    h.args[0]!.command = "printf before";
    let change = true;
    summarize.mockImplementation((...args) => {
      const value = original(...args);
      if (change) { change = false; h.tools[0]!.updateArgs({ command: "printf fresh" }); }
      return value;
    });
    h.render();
    expect(h.render().map(stripTerminalSequences).join("\n")).toContain("printf fresh");
    expect(summarize.mock.calls.length).toBe(2);
  });
});

describe("ingress text ownership", () => {
  const parameters = {type: "object", properties: {input: {type: "string"}}, required: ["input"]};
  const accepted = (name: string) => "*** Begin Patch\n*** Add File: " + name + "\n+one\n*** End Patch";
  const change = "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new";
  function input(args: unknown, details: unknown = {patch: change}) {
    return {toolName: "apply_patch", parameters, request: {args, complete: true, source: "recorded"},
      lifecycle: {kind: "native", phase: "settled"}, result: {details, isError: false}} as const;
  }

  it("compares only current readable values and decodes once per installation, independently of success", () => {
    const reader = new CallIngress();
    const decode = vi.spyOn(patch, "decodePatch"), diff = vi.spyOn(edits, "countPatchChanges");
    let text = accepted("a"), unreadable = false;
    const read = vi.fn(() => { if (unreadable) throw Error("access lost"); return text; });
    const source = input({get input() { return read(); }});
    const first = reader.refresh(source, true);
    expect(first.targets?.[0]).toMatchObject({path: "a", lines: ["+one"]});
    expect(first.metrics.applied).toMatchObject({kind: "known", value: {added: 1, removed: 1}});
    expect(reader.refresh(source, true)).toBe(first);
    expect(read).toHaveBeenCalledTimes(2);
    expect(decode).toHaveBeenCalledOnce(); expect(diff).toHaveBeenCalledOnce();

    text = accepted("b");
    expect(reader.refresh(source, false).targets?.[0]?.path).toBe("b");
    text = accepted("a");
    expect(reader.refresh(source, true)).toBe(first);
    expect(decode).toHaveBeenCalledTimes(2);
    text = text.slice(0, -1) + "j";
    expect(reader.refresh(source, true).targets).toBeUndefined();
    expect(reader.refresh(source, true).targets).toBeUndefined();
    expect(decode).toHaveBeenCalledTimes(3);
    unreadable = true;
    expect(reader.refresh(source, true).targets).toBeUndefined();
    unreadable = false;
    expect(reader.refresh(source, true).targets).toBeUndefined();
    expect(decode).toHaveBeenCalledTimes(4);
    text = "";
    expect(reader.refresh(source, true).targets).toBeUndefined();
    expect(reader.refresh(source, true).targets).toBeUndefined();
    expect(decode).toHaveBeenCalledTimes(5);
    text = accepted("b");
    const failed = reader.refresh({...source, result: {...source.result, isError: true}}, true);
    expect(failed.targets?.[0]?.path).toBe("b");
    expect(failed.metrics.applied.kind).toBe("unavailable");
    expect(diff).toHaveBeenCalledOnce();
    expect(reader.refresh(source, true).metrics.applied.kind).toBe("known");
    expect(diff).toHaveBeenCalledTimes(2);
    expect(first.targets?.[0]?.path).toBe("a");
  });

  it("uses no prior owner's result across release, a changed declaration or a failed update", () => {
    const decode = vi.spyOn(patch, "decodePatch"), source = input({input: accepted("a")});
    const a = new CallIngress(), b = new CallIngress();
    const old = a.refresh(source, true);
    expect(a.refresh(source, false)).toBe(old);
    expect(b.refresh(source, true)).toEqual(old);
    expect(decode).toHaveBeenCalledTimes(2);
    a.release();
    expect(a.refresh(source, true)).toEqual(old);
    expect(a.refresh({...source, parameters: {type: "object", properties: {}}}, true).targets).toBeUndefined();
    expect(a.refresh(source, true)).toEqual(old);
    expect(decode).toHaveBeenCalledTimes(4);
    expect(() => a.refresh({...source, get parameters(): never { throw Error("lost"); }}, true)).toThrow();
    expect(a.refresh(source, true)).toEqual(old);
    expect(decode).toHaveBeenCalledTimes(5);
    for (const read of [interpretToolSummary, interpretToolSummary]) expect(read(source)).toEqual(old);
    expect(decode).toHaveBeenCalledTimes(7);
    expect(b.refresh(source, true)).toEqual(old);
    expect(decode).toHaveBeenCalledTimes(7);
  });
});

describe("corrections after native callbacks", () => {
  function openReads() {
    const h = fixture("read", 3);
    h.targets()[0]!.setExpanded(true);
    h.tools[0]!.setExpanded(true);
    const last = h.results[2]!;
    const addLine = (deliver = false) => {
      last.content[0]!.text += "\nextra";
      if (deliver) h.tools[2]!.updateResult(last);
      else h.tools[2]!.invalidate();
    };
    h.requests.mockClear();
    return {...h, addLine, draw: () => stripTerminalSequences(h.render().join("\n"))};
  }

  it("schedules only the newer delivery when it joined a request that then failed", () => {
    const h = openReads();
    h.body.mockImplementation(h.addLine);
    h.requests.mockImplementationOnce(() => {
      h.detach.delivered();
      throw Error("failed after a new delivery");
    });
    expect(h.draw()).toContain("3 lines");
    expect(h.requests).toHaveBeenCalledTimes(2);
    expect(h.body).toHaveBeenCalledOnce();
    expect(h.draw()).toContain("4 lines");
    expect(h.requests).toHaveBeenCalledTimes(3);
    expect(h.draw()).toContain("5 lines");
    expect(h.requests).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("limits renderer feedback until fresh input (result delivery: %s)", notify => {
    const h = openReads();
    h.body.mockImplementation(() => h.addLine(notify));
    expect(h.draw()).toContain("3 lines");
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.draw()).toContain("4 lines");
    expect(h.requests).toHaveBeenCalledOnce();
    h.tools[1]!.updateResult({...h.results[1]!, durationMs: 2100});
    const before = h.requests.mock.calls.length;
    expect(h.draw()).toContain("5 lines");
    expect(h.requests).toHaveBeenCalledTimes(before + 1);
    h.tools[1]!.updateResult({...h.results[1]!, durationMs: 3100});
    expect(h.requests).toHaveBeenCalledTimes(before + 1);
    expect(h.draw()).toContain("6 lines");
    expect(h.requests).toHaveBeenCalledTimes(before + 2);
    h.draw();
    expect(h.requests).toHaveBeenCalledTimes(before + 2);
    h.detach();
    h.draw();
    expect(h.requests).toHaveBeenCalledTimes(before + 2);
  });

  it("preserves the same controls, effects and next state when every read has to decode again", () => {
    const decode = vi.spyOn(reads, "measureReadBody");
    function run(fresh: boolean) {
      if (fresh) {
        const prepare = CallIngress.prototype.prepare;
        vi.spyOn(CallIngress.prototype, "prepare").mockImplementation(function(this: CallIngress, input, commit) {
          this.release();
          return prepare.call(this, input, commit);
        });
      }
      const h = openReads();
      const first = h.targets()[0]!;
      decode.mockClear();
      const observe = () => {
        const output = h.draw();
        const [group, member] = h.targets();
        return {output, sameGroup: group === first, open: group?.expanded, label: group?.label,
          memberOpen: member?.expanded, requests: h.requests.mock.calls.length, paints: h.body.mock.calls.length};
      };
      h.tools[1]!.invalidate();
      const initial = observe();
      h.body.mockImplementationOnce(h.addLine);
      const stale = observe(), corrected = observe();
      first.setExpanded(false);
      const folded = observe();
      h.detach();
      return {trace: {initial, stale, corrected, folded}, decodes: decode.mock.calls.length};
    }
    const steady = run(false), fresh = run(true);
    expect(fresh.decodes).toBeGreaterThan(steady.decodes);
    expect(fresh.trace).toEqual(steady.trace);
    expect(steady.trace.stale).toMatchObject({sameGroup: true, requests: 1, memberOpen: true});
    expect(steady.trace.corrected.output).toContain("4 lines");
    expect(steady.trace.folded.open).toBe(false);
  });

  it("does not confuse bare schedule requests with a new input", () => {
    const h = openReads();
    h.body.mockImplementation(() => {
      const copy = Reflect.get(h.tools[2]!, "result");
      copy.content[0].text += "\nmore";
      h.tools[2]!.invalidate();
    });
    h.draw();
    h.requests();
    h.draw();
    expect(h.requests).toHaveBeenCalledTimes(2);
    h.body.mockImplementationOnce(() => {
      h.detach.delivered();
      Reflect.get(h.tools[2]!, "result").content[0].text += "\nmore";
      h.tools[2]!.invalidate();
    });
    h.draw();
    expect(h.requests).toHaveBeenCalledTimes(3);
    h.body.mockImplementationOnce(() => { h.detach.delivered(); h.tools[2]!.updateResult(h.results[2]!); });
    h.draw();
    expect(h.requests).toHaveBeenCalledTimes(4);
  });
});

// Exercise Pi's two enclosing operations with the actual mount, render and
// update hooks. A host can ask for just a suffix or even no tool lines.
function observedHost(count: number, calls?: CallHistory) {
  const presentation = nextPresentation();
  const h = fixture("read", count, {}, calls);
  return {...h, host: presentation()};
}

describe("menu retries", () => {
  it.each(["draw", "measure", "after", "none"])("renews the menu attempt for an independent delivery in %s", delivery => {
    const h = observedHost(1);
    h.render(); h.requests.mockClear();
    h.detach.menuRendered(false);
    expect(h.requests).toHaveBeenCalledTimes(1);
    h.host.draw(() => { if (delivery === "draw") h.detach.delivered(); });
    if (delivery === "measure") h.host.measureLayout(() => h.detach.delivered());
    if (delivery === "after") h.detach.delivered();
    h.detach.menuRendered(false);
    expect(h.requests).toHaveBeenCalledTimes(delivery === "none" ? 1 : 2);
  });

  it.each(["cancel", "retry", "none"])("flushes only a still-due menu retry after measurement: %s", state => {
    const h = observedHost(1);
    h.render(); h.requests.mockClear();
    h.host.measureLayout(() => {
      if (state !== "none") h.detach.menuRendered(false);
      if (state === "cancel") h.detach.menuRendered(true);
    });
    expect(h.requests).toHaveBeenCalledTimes(state === "retry" ? 1 : 0);
  });

  it.each([false, true])("keeps an interrupted menu's retry separate from content draws (draw hook: %s)", hooked => {
    const render = vi.fn();
    const frame = contentDraw(render, () => hooked, () => false);
    const content = () => { frame.begin(); frame.finish(); };
    frame.menu(false);
    expect(render).toHaveBeenCalledOnce();
    content();
    frame.menu(false);
    content();
    frame.menu(false);
    expect(render).toHaveBeenCalledOnce();
    frame.input();
    frame.menu(false);
    expect(render).toHaveBeenCalledTimes(2);
    content();
    frame.menu(true);
    render.mockImplementationOnce(() => { frame.menu(false); throw new Error("unavailable host"); });
    frame.menu(false);
    frame.menu(false);
    expect(render).toHaveBeenCalledTimes(3);
    frame.detach();
    frame.menu(true);
    frame.menu(false);
    expect(render).toHaveBeenCalledTimes(3);
  });

  it("cannot borrow prior details for menu rows outside the prepared window", () => {
    const h = observedHost(3);
    h.chat.children.splice(2, 0, new Text("gap"));
    const menu = new ToolNavigation(h.targets);
    const labels = () => stripTerminalSequences(menu.renderMenu(100, () => true).lines.join("\n"));
    expect(labels()).toMatch(/2 lines.*file-2/s);
    h.results[0]!.content[0]!.text += "\nmore";
    Reflect.set(h.args[2]!, "path", "/tmp/changed.txt");
    h.tools[0]!.invalidate(); h.tools[2]!.invalidate();

    let other: string[] = [];
    const choose: LabelWindow = targets => {
      choose.prepare = label => { other = targets.map(target => label(target)); };
      return [];
    };
    h.targets(choose);
    expect(other).toHaveLength(2);
    expect(other.join("")).not.toMatch(/2 lines|file-2/);
    expect(labels()).toMatch(/3 lines.*changed\.txt/s);
  });

});

describe("shared layout and transitions", () => {
  it("refreshes shared content on renderer invalidation", () => {
    const h = observedHost(3);
    h.targets()[0]!.setExpanded(true);
    h.render();
    h.tools[0]!.setExpanded(true);
    const first = h.tools[0]!, definition = Reflect.get(first, "toolDefinition");
    const renderResult = vi.fn(() => new Text("body")).mockImplementationOnce(() => {
      h.results[0]!.content[0]!.text += "\nmore";
      first.invalidate();
      return new Text("body");
    });
    Reflect.set(first, "toolDefinition", {...definition, renderResult});
    first.setExpanded(false);
    expect(renderResult).toHaveBeenCalledTimes(2);
    expect(h.render().join("")).toContain("4 lines");
  });

  it("reuses unchanged contributions in menus, measurement and draws beside opaque messages", () => {
    const h = observedHost(3), card = h.tools[2]!, reply = h.results[2]!;
    h.chat.addChild(new Text("message"));
    expect(h.render().join("")).toContain("3 lines");
    const sampled = vi.spyOn(phase, "progress");
    const measure = () => h.host.measureLayout(() => h.tools[0]!.render(80).join(""));
    const nav = new ToolNavigation(h.targets);
    nav.act("down");
    expect(nav.menu().items[0]!.label).toContain("3 lines");
    expect(measure()).toContain("3 lines");
    h.render();
    expect(sampled).not.toHaveBeenCalled();
    sampled.mockClear();

    reply.content[0]!.text += "\nsecond";
    card.invalidate();
    expect(measure()).toContain("4 lines");
    expect(h.render().join("")).toContain("4 lines");
    expect(sampled).toHaveBeenCalledOnce();
    sampled.mockClear();
    reply.content[0]!.text += "\nthird";
    Reflect.get(card, "updateDisplay").call(card);
    expect(nav.menu().items[0]!.label).toContain("5 lines");
    expect(sampled).toHaveBeenCalledTimes(1);
    card.updateResult(reply, true);
    expect(h.render().join("")).toContain("Reading 3 files");
    sampled.mockClear();
    measure();
    expect(sampled).not.toHaveBeenCalled();
  });

  it("measures a new folded heading once without fitting its hidden rows", () => {
    const h = observedHost(1);
    h.chat.clear();
    const def = createEditToolDefinition("/tmp");
    const patch = "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n";
    const cards = Array.from({length: 12}, (_, i) => {
      const card = new ToolExecutionComponent("edit", String(i), {path: "/tmp/" + i, edits: []},
        {}, def, {requestRender: vi.fn()} as never, "/tmp");
      card.updateResult({isError: false, content: [], details: {patch}});
      h.chat.addChild(card);
      return card;
    });
    const decode = vi.spyOn(edits, "countPatchChanges"), fit = vi.spyOn(display, "settledLine");
    const measure = () => h.host.measureLayout(() => cards[0]!.render(80));
    const first = measure();
    expect(first.join("")).toContain("+12");
    expect(measure()).toEqual(first);
    expect(decode.mock.calls.reduce((bytes, [input]) => bytes + input.length, 0)).toBe(cards.length * patch.length);
    expect(h.render()).toEqual(first);
    expect(measure()).toEqual(first);
    expect(h.render()).toEqual(first);
    expect(decode).toHaveBeenCalledTimes(cards.length);
    expect(fit).not.toHaveBeenCalled();
  });

  it("reads each source value once per admission and never while fitting or navigating the prepared rows", () => {
    const h = observedHost(2);
    const read = vi.fn(), late = vi.fn();
    let ready = false;
    const watch = (source: object, key: string) => {
      const field = Reflect.get(source, key);
      Object.defineProperty(source, key, {configurable: true, enumerable: true, get() {
        if (ready) late(key);
        read(key);
        return field;
      }});
    };
    watch(h.args[0]!, "path");
    watch(h.results[0]!, "isError");
    watch(h.results[0]!.content[0]!, "text");
    watch(h.results[0]!, "content");
    h.tools[0]!.invalidate();
    read.mockClear();
    const [header] = h.targets();
    expect(read.mock.calls.flat().sort()).toEqual(["content", "isError", "path", "text"]);
    header!.setExpanded(true);
    const targets = h.targets();
    read.mockClear();
    h.host.draw(() => {
      ready = true;
      try {
        expect(targets[0]!.label).toContain("2 files");
        expect(targets[1]!.label).toContain("file-0");
        expect(h.tools[0]!.render(80).join("")).toContain("file-0");
      } finally { ready = false; }
    }); // Only the extension's own heading and row are invoked.
    expect(late).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps an unchanged heading when a renderer reports equivalent counts", () => {
    const h = observedHost(3);
    const decode = vi.spyOn(reads, "measureReadBody");
    const measure = () => h.host.measureLayout(() => h.tools[0]!.render(80));
    expect(measure()).toEqual(measure());
    expect(decode).not.toHaveBeenCalled();
    const header = h.targets()[0]!;
    header.setExpanded(true); h.tools[0]!.setExpanded(true);
    h.requests.mockClear();
    const initial = h.render();
    h.body.mockImplementationOnce(() => { h.results[2]!.content[0]!.text = "same line count"; h.tools[2]!.invalidate(); });
    expect(h.render()).toEqual(initial);
    expect(decode).not.toHaveBeenCalled();
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render()).toEqual(initial);
    expect(decode).toHaveBeenCalledOnce();
    expect(h.targets()[0]).toBe(header);
  });

  it("checks keyboard assignment against the mounted receiver", () => {
    const history = new CallHistory(), h = observedHost(3, history);
    const group = h.targets()[0]!;
    group.setExpanded(true);
    const list = h.targets(), held = list[1]!, cached = list.at(-1)!;
    const selected = h.tools[2]!;
    const setter = vi.spyOn(selected, "setExpanded");
    const navigation = new ToolNavigation(h.targets);
    navigation.act("toggle");
    expect(setter).toHaveBeenCalledExactlyOnceWith(true);

    h.chat.removeChild(h.tools[0]!);
    held.setExpanded(true);
    expect(held.expanded).toBe(false);

    const replay = new ToolNavigation(() => [cached]);
    h.chat.removeChild(h.tools[2]!);
    replay.act("toggle");
    expect(setter).toHaveBeenCalledOnce();
  });

  it("checks a held control during bulk assignment without publishing another order", () => {
    const h = observedHost(3);
    h.targets()[0]!.setExpanded(true);
    const [, first, , last] = h.targets();
    const invoke = vi.fn(() => {
      h.chat.removeChild(h.tools[2]!);
      last!.setExpanded(true);
      first!.setExpanded(true);
    });
    h.detach.bulk(invoke);
    expect(invoke).toHaveBeenCalledOnce();
    expect(h.tools.map(tool => Reflect.get(tool, "expanded"))).toEqual([true, false, false]);
  });

  it.each(["menu", "move"] as const)("does not correct an unchanged displayed heading or item after %s and measurement", action => {
    const h = observedHost(12);
    const heading = h.targets()[0]!;
    heading.setExpanded(true);
    const before = h.render();
    h.requests.mockClear();
    const navigation = new ToolNavigation(h.targets);
    if (action === "menu") expect(navigation.menu().items.length).toBeLessThan(h.tools.length);
    else navigation.act("up");

    h.host.measureLayout(() => h.tools[0]!.render(80));
    expect(h.requests).not.toHaveBeenCalled();
    expect(h.render()).toEqual(before);
    h.host.measureLayout(() => {
      h.results[0]!.content[0]!.text += "\nextra";
      h.tools[0]!.updateResult(h.results[0]!);
    });
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render().join("")).toContain("13 lines");
  });

  it("uses the fold Pi left behind when the setter runs during a measurement", () => {
    const h = observedHost(2);
    const group = h.targets()[0]!;
    group.setExpanded(true);
    const item = h.targets()[1]!;
    group.setExpanded(false);
    h.host.measureLayout(() => {
      h.tools[0]!.setExpanded(true);
      expect(item.expanded).toBe(true);
    });
    expect(group.expanded).toBe(true);
    expect(h.targets()[1]!.expanded).toBe(true);
  });

  it.each(["card", "history"] as const)("refreshes held item and heading labels after a %s delivery", delivery => {
    const history = new CallHistory(), h = observedHost(2, history);
    const name = "read", parameters = createReadTool("/tmp").parameters;
    const calls = h.tools.map((_, i) => ({type: "toolCall", name, id: "read-" + i, arguments: h.args[i]}));
    const replies = h.results.map((result, i) => ({...result, role: "toolResult", toolName: name, toolCallId: calls[i]!.id}));
    if (delivery === "card") history.restore([
      {type: "message", message: {role: "system", toolsAdded: [{name, parameters}]}},
      {type: "message", message: {role: "assistant", stopReason: "toolUse", content: calls}},
      ...replies.map(message => ({type: "message", message})),
    ]);
    else {
      const assistant = {role: "assistant", stopReason: "toolUse", content: calls};
      history.finalize(assistant, assistant, new Map(), new Map([[name, parameters]]));
      for (const reply of replies) history.execution(reply, reply);
    }
    const group = h.targets()[0]!;
    group.setExpanded(true);
    const item = h.targets()[1]!;
    expect(group.label).toContain("2 files (2 lines)");
    replies[0]!.content[0]!.text += "\nsecond";
    if (delivery === "card") h.tools[0]!.updateResult(replies[0]!);
    else history.execution(replies[0]!, replies[0]!);
    expect(item.label).toContain("2 lines");
    expect(group.label).toContain("2 files (3 lines)");
  });

  it.each([false, true])("preserves eligible decodes across placement with a mutable operation (recorded: %s)", recorded => {
    const history = recorded ? new CallHistory() : undefined, h = observedHost(1, history);
    h.chat.clear();
    const input = "*** Begin Patch\n*** Add File: a\n+one\n*** End Patch";
    const mount = (name: string, key: string, value: string) => {
      const parameters = {type: "object", required: [key], properties: {[key]: {type: "string"}}};
      const definition = {name, label: name, description: "", parameters, execute: async () => ({content: [], details: undefined})};
      const args = {[key]: value};
      const reply = {role: "toolResult", toolName: name, toolCallId: name, isError: false,
        content: [{type: "text" as const, text: "one\ntwo\nthree"}], details: {patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new"}};
      const call = {type: "toolCall", id: name, name, arguments: args};
      const card = new ToolExecutionComponent(name, name, args, {}, definition, {requestRender: vi.fn()} as never, "/tmp");
      card.updateResult(reply);
      return {definition, call, reply, card};
    };
    const edit = mount("external_patch", "patch", input), other = mount("foreign", "param", "ordinary");
    other.reply.content.push({type: "text", text: "last"});
    const pair = [edit, other];
    history?.restore([
      {type: "message", message: {role: "system", toolsAdded: pair.map(row => row.definition)}},
      {type: "message", message: {role: "assistant", stopReason: "toolUse", content: pair.map(row => row.call)}},
      ...pair.map(row => ({type: "message", message: row.reply})),
    ]);
    for (const {card} of pair) h.chat.addChild(card);
    const decode = vi.spyOn(patch, "decodePatch"), count = vi.spyOn(metrics, "countTextLines");
    const before = h.render();
    expect(before.join("")).toContain("Edited a");
    expect(before.join("")).toContain("4 lines");
    expect(decode).toHaveBeenCalled();
    expect(count).toHaveBeenCalled();
    decode.mockClear();
    count.mockClear();
    const nav = new ToolNavigation(h.targets);
    nav.act("up");
    expect(h.render()).toEqual(before);
    h.detach.bulk(() => { for (const {card} of pair) card.setExpanded(false); });
    for (let i = 0; i < 2; i++) h.host.draw(() => []);
    expect(h.render()).toEqual(before);
    expect(decode).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();

    other.reply.content[1]!.text = "last\nblock";
    other.card.updateResult(other.reply);
    expect(h.render().join("")).toContain("5 lines");
  });

  it("keeps the request and reply decodes of a recorded patch across placement until their own release", () => {
    const history = new CallHistory(), h = observedHost(1, history);
    h.chat.clear();
    const name = "apply_patch", id = "patch";
    const parameters = {type: "object", required: ["input"], properties: {input: {type: "string"}}};
    const args = {input: "*** Begin Patch\n*** Add File: a\n+one\n*** End Patch"};
    const details = {patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new"};
    const definition = {name, label: "Patch", description: "Apply a patch", parameters,
      execute: async () => ({content: [], details: undefined})};
    const submission = {type: "toolCall", id, name, arguments: args};
    const reply = {role: "toolResult", toolCallId: id, toolName: name, isError: false, content: [], details};
    const entry = {type: "message", id: "r", message: reply};
    const entries = [
      {type: "message", id: "s", message: {role: "system", toolsAdded: [definition]}},
      {type: "message", id: "a", message: {role: "assistant", stopReason: "toolUse", content: [submission]}},
      entry,
    ];
    history.restore(entries);
    const card = new ToolExecutionComponent(name, id, args, {}, definition, {requestRender: vi.fn()} as never, "/tmp");
    card.updateResult(reply);
    h.chat.addChild(card);
    const initial = h.render();
    expect(initial.join("")).toContain("Edited a");
    const decode = vi.spyOn(patch, "decodePatch"), applied = vi.spyOn(edits, "countPatchChanges");
    const navigation = new ToolNavigation(h.targets);
    navigation.act("up");
    expect(h.render()).toEqual(initial);
    h.detach.bulk(() => card.setExpanded(false));
    expect(h.render()).toEqual(initial);
    for (let i = 0; i < 2; i++) h.host.draw(() => []);
    expect(h.render()).toEqual(initial);
    expect(decode).not.toHaveBeenCalled();
    expect(applied).not.toHaveBeenCalled();

    args.input = args.input.replace("File: a", "File: b");
    details.patch = details.patch.replace("+new", "+new\n+more").replace("+1 @@", "+1,2 @@");
    history.restore(entries);
    navigation.act("up");
    const changed = h.render().join("");
    expect(changed).toContain("Edited b");
    expect(changed).toContain("+2");
  });

  it("keeps an unchanged card decode across movement but not a loss of its measurement role", () => {
    const h = observedHost(1), card = h.tools[0]!;
    const navigation = new ToolNavigation(h.targets);
    const definition = Reflect.get(card, "toolDefinition");
    const pathOnly = {type: "object", required: ["path"], properties: {path: {type: "string"}}};
    const initial = h.render();
    const decode = vi.spyOn(reads, "measureReadBody");
    navigation.act("up");
    expect(h.render()).toEqual(initial);
    expect(decode).not.toHaveBeenCalled();

    Reflect.set(card, "toolDefinition", {...definition, parameters: pathOnly});
    card.invalidate();
    navigation.act("down");
    Reflect.set(card, "toolDefinition", definition);
    card.invalidate();
    expect(h.render()).toEqual(initial);
    expect(decode).toHaveBeenCalledOnce();
    h.results[0]!.content[0]!.text += "\nadded";
    card.invalidate();
    navigation.act("up");
    expect(navigation.menu().items[0]!.label).toContain("2 lines");
    expect(decode).toHaveBeenCalledTimes(2);

    Reflect.set(card, "toolDefinition", {...definition, parameters: {}});
    card.invalidate();
    navigation.act("down");
    Reflect.set(card, "toolDefinition", definition);
    card.invalidate();
    expect(navigation.menu().items[0]!.label).toContain("2 lines");
    expect(decode).toHaveBeenCalledTimes(3);
    expect(h.render().join("")).toContain("2 lines");
    expect(decode).toHaveBeenCalledTimes(3);
  });

  it("refreshes both invalidated contributors on the following draw", () => {
    const h = observedHost(4);
    h.chat.children.splice(2, 0, new Text("break", 0, 0));
    const reads = [0, 0, 0, 0];
    h.results.forEach((result, i) => Object.defineProperty(result, "structuredContent", {
      get() { reads[i]!++; return undefined; },
    }));
    h.requests.mockClear();
    const first = h.host.draw(() => {
      const heading = h.tools[0]!.render(80);
      h.results[1]!.content[0]!.text += "\nnew";
      h.tools[1]!.invalidate();
      h.results[3]!.content[0]!.text += "\nnew";
      h.tools[3]!.invalidate();
      return heading;
    });
    expect(first.join("")).toContain("2 lines");
    expect(reads).toEqual([0, 0, 0, 0]);
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render().join("")).toMatch(/3 lines.*3 lines/s);
    expect(reads).toEqual([0, 1, 0, 1]);
  });

  it("fits only demanded captions and folds each changed, visible run once", () => {
    const h = observedHost(48);
    h.chat.children.splice(24, 0, new Text("barrier", 0, 0));
    const fold = vi.spyOn(headings, "foldMembers"), fit = vi.spyOn(display, "settledLine");
    const range = (from: number, to: number) => stripTerminalSequences(
      h.host.draw(() => h.tools.slice(from, to).flatMap(tool => tool.render(80))).join("\n"));
    const [left, right] = h.targets();
    expect(range(26, 48)).toBe("");
    expect(fold).not.toHaveBeenCalled();
    expect(range(24, 48)).toContain("24 lines");
    expect(fold.mock.calls.map(([members]) => members.length)).toEqual([24]);
    expect(range(0, 48)).toContain("24 lines");
    expect(fold).toHaveBeenCalledTimes(2);
    h.results[4]!.content[0]!.text = "a\nb";
    h.tools[4]!.invalidate();
    expect(range(24, 48)).toContain("24 lines");
    expect(fold).toHaveBeenCalledTimes(2);
    expect(range(0, 48)).toContain("25 lines");
    expect(fold).toHaveBeenCalledTimes(3);
    expect(h.targets()).toEqual([left, right]);
    expect(fit).not.toHaveBeenCalled();
    expect(h.body).not.toHaveBeenCalled();
    right!.setExpanded(true);
    expect(range(45, 48)).toContain("file-47");
    expect(fit).toHaveBeenCalledTimes(3);
    expect(fold).toHaveBeenCalledTimes(3);
  });

  it.each([16, 128])("does not fit separated offscreen calls in a history of %i", n => {
    const h = observedHost(n);
    h.chat.children = h.tools.flatMap<Component>(tool => [tool, new Text("break", 0, 0)]);
    const fit = vi.spyOn(display, "settledLine");
    const tail = () => h.host.draw(() => h.tools.slice(-4).flatMap(tool => tool.render(80)));
    expect(tail().join("")).toContain("file-" + (n - 1));
    expect(fit).toHaveBeenCalledTimes(4);
    expect(tail()).toEqual(tail());
    expect(fit).toHaveBeenCalledTimes(4);
    h.results[n - 1]!.content[0]!.text = "one\ntwo";
    h.tools[n - 1]!.invalidate();
    expect(tail().join("")).toContain("2 lines");
    expect(fit).toHaveBeenCalledTimes(5);
  });

  it.each(["height", "onscreen", "offscreen"] as const)("shares the published choice across a merge and split: %s", at => {
    const h = observedHost(4);
    const reply = new AssistantMessageComponent();
    const content: unknown[] = [{type: "toolCall", name: "read", id: "bridge", arguments: {path: "a"}}];
    const message = {role: "assistant", content, stopReason: "toolUse"} as const;
    const update = () => reply.updateContent(message as never, false);
    const prose = {type: "text", text: "break"};
    content.push(prose);
    update();
    h.chat.children.splice(2, 0, reply);
    const headers = () => h.targets().filter(t => t.kind === "group");
    const [left, right] = headers();
    expect(left && right).toBeDefined();
    left!.setExpanded(true);
    h.render();
    content.pop();
    update();
    if (at === "height") {
      const measured = h.host.measureLayout(() => h.tools[0]!.render(80));
      expect(measured.join("")).toContain("4 files");
      expect(h.host.draw(() => h.tools[0]!.render(80))).toEqual(measured);
    } else if (at === "onscreen") expect(h.render().join("")).toContain("4 files");
    else h.host.draw(() => []);
    content.push(prose);
    update();
    h.render();
    const after = headers();
    expect(after.map(item => item.expanded)).toEqual([true, true]);
    expect(after).not.toContain(right);
    after[1]!.setExpanded(!after[1]!.expanded);
    expect(headers().map(item => item.expanded)).toEqual([true, false]);
  });

  it.each([false, true])("coalesces renderer notifications during measurement for the next draw (history: %s)", history => {
    const h = observedHost(3, history ? new CallHistory() : undefined), last = h.results[2]!;
    h.targets()[0]!.setExpanded(true);
    h.tools[0]!.setExpanded(true);
    const draw = () => stripTerminalSequences(h.render().join("\n"));
    const measure = () => h.host.measureLayout(() => stripTerminalSequences(h.tools[0]!.render(80).join("\n")));
    expect(draw()).toContain("3 lines");
    h.requests.mockClear(); h.body.mockClear();
    h.body.mockImplementationOnce(() => {
      last.content[0]!.text += "\nline";
      h.tools[2]!.updateResult(last);
      h.tools[0]!.invalidate();
    });
    expect(measure()).toContain("3 lines");
    expect(h.body).toHaveBeenCalledOnce();
    expect(h.requests).toHaveBeenCalledOnce();
    expect(draw()).toContain("4 lines");
    expect(h.requests).toHaveBeenCalledOnce();
  });

  it("does not let a card notification replace an accepted result during measurement", () => {
    const history = new CallHistory();
    const h = observedHost(3, history);
    const id = "read-2";
    const response = {role: "assistant", stopReason: "toolUse",
      content: [{type: "toolCall", name: "read", id, arguments: h.args[2]}]};
    history.start(response, new Map([["read", createReadTool("/tmp").parameters]]));
    history.finalize(response, response, new Map(), new Map());
    history.execution({toolCallId: id, toolName: "read"}, h.results[2]);
    h.targets()[0]!.setExpanded(true);
    h.tools[0]!.setExpanded(true);
    expect(h.render().join("")).toContain("3 lines");
    h.requests.mockClear();
    h.body.mockImplementationOnce(() => {
      h.tools[2]!.updateResult({...h.results[2]!, content: [{type: "text", text: "not\naccepted"}]});
    });
    h.host.measureLayout(() => h.tools[0]!.render(80));
    expect(h.render().join("")).toContain("3 lines");
    expect(h.requests).not.toHaveBeenCalled();
  });

  it("does not turn a failed input request into a correction on the next height check", () => {
    const h = observedHost(3);
    expect(h.render().join("")).toContain("3 lines");
    h.requests.mockClear();
    h.requests.mockImplementationOnce(() => { throw Error("unavailable"); });
    const result = h.results[2]!;
    result.content[0]!.text += "\nnew";
    h.tools[2]!.updateResult(result);
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.host.measureLayout(() => h.tools[0]!.render(80)).join("")).toContain("4 lines");
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render().join("")).toContain("4 lines");
  });

  it.each([false, true])("corrects a completed reply boundary on update or invalidation (notified during draw: %s)", notified => {
    const h = observedHost(4);
    const reply = new AssistantMessageComponent();
    const content: unknown[] = [{type: "toolCall", name: "read", id: "bridge", arguments: {path: "a"}}];
    const message = {role: "assistant", content, stopReason: "toolUse"} as const;
    reply.updateContent(message as never, false);
    h.chat.children.splice(2, 0, reply);
    const draw = () => stripTerminalSequences(h.render().join("\n"));
    expect(draw()).toContain("4 files");
    h.requests.mockClear();
    h.host.draw(() => {
      const heading = h.tools[0]!.render(80).join("");
      content.push({type: "text", text: "break"});
      if (notified) reply.updateContent(message as never, false);
      expect(heading).toContain("4 files");
    });
    if (!notified) {
      expect(h.requests).not.toHaveBeenCalled();
      reply.invalidate();
    }
    expect(h.requests).toHaveBeenCalledOnce();
    expect(draw().match(/2 files/g)).toHaveLength(2);
    expect(h.requests).toHaveBeenCalledOnce();
  });

  it("recovers after a scheduling failure without retrying the renderer or suppressing the next draw", () => {
    const h = observedHost(3);
    h.targets()[0]!.setExpanded(true);
    h.tools[0]!.setExpanded(true);
    h.requests.mockClear();
    h.requests.mockImplementationOnce(() => { throw Error("scheduling failed"); });
    h.body.mockImplementation(() => { h.results[2]!.content[0]!.text += "\nline"; h.tools[2]!.invalidate(); });
    expect(h.render().join("")).toContain("3 lines");
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render().join("")).toContain("4 lines");
    expect(h.requests).toHaveBeenCalledTimes(2);
    expect(h.body).toHaveBeenCalledTimes(2);
  });

  it("propagates the renderer failure and accepts the next draw", () => {
    const h = observedHost(4);
    expect(() => h.host.draw(() => {
      h.tools[0]!.render(80);
      throw Error("body");
    })).toThrow("body");
    expect(h.render().join("")).toContain("4 files");
  });

  it("checks a notified bridge changed by a renderer only once without new input", () => {
    const h = observedHost(4);
    const reply = new AssistantMessageComponent();
    const content: unknown[] = [{type: "toolCall", name: "read", id: "bridge", arguments: {path: "a"}}];
    const message = {role: "assistant", content, stopReason: "toolUse"} as const;
    reply.updateContent(message as never, false);
    h.chat.children.splice(2, 0, reply);
    expect(h.render().join("")).toContain("4 files");
    h.requests.mockClear();
    function change() {
      h.host.draw(() => {
        h.tools[0]!.render(80);
        if (content.length === 1) content.push({type: "text", text: "break"});
        else content.pop();
        reply.updateContent(message as never, false);
      });
    }
    change();
    expect(h.requests).toHaveBeenCalledOnce();
    change();
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render().join("")).toContain("4 files");
  });

  it("skips stable order scans when drawing, navigating or folding", () => {
    const h = observedHost(80);
    let visits = 0;
    const children = h.chat.children;
    const counted = new Proxy(children, {get(list, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) visits++;
      return Reflect.get(list, key, receiver);
    }});
    h.chat.children = counted;
    function budget(operation: () => void) {
      visits = 0;
      operation();
      expect(visits).toBe(0);
    }
    const group = h.targets()[0]!;
    group.setExpanded(true);
    budget(() => { for (const [i, tool] of h.tools.entries()) tool.updateResult(h.results[i]!); });
    budget(() => { h.targets(); });
    budget(() => h.detach.bulk(() => { for (const tool of h.tools) tool.setExpanded(true); }));
    // The fixture drives delivery so any accesses to Pi's list are ours.
    budget(() => {
      h.detach.delivered();
      h.host.draw(() => h.tools.map(t => t.render(80)));
    });
    const previous = new Map(h.tools.map(card => [card, card.render]));
    counted[40] = new Text("barrier", 0, 0);
    h.detach.orderChanged();
    const split = h.targets().filter(t => t.kind === "group");
    expect(split.map(t => t.expanded)).toEqual([true, true]);
    expect(split).not.toContain(group);
    const removed = counted.splice(12, 50);
    expect(h.targets().filter(t => t.kind === "item")).toHaveLength(30);
    for (const card of removed) if (card instanceof ToolExecutionComponent)
      expect(card.render).not.toBe(previous.get(card));
    h.chat.clear();
    expect(h.targets()).toEqual([]);
    for (const tool of h.tools) expect(tool.render).not.toBe(previous.get(tool));
    h.detach();
  });
});
