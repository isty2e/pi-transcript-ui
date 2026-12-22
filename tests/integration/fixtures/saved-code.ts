import { expect, vi } from "vitest";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { MouseRegion, Text, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { compactionFixture, usage } from "./compaction.js";

export const savedCodeFixture: typeof compactionFixture = options =>
  compactionFixture({codeLayout: "items", showCodeSections: true, ...options});

export const code = 'text("USER SOURCE");';
export const text = (value: string) => ({type: "text" as const, text: value});

export function declaration(id: string, name = "exec", args: Record<string, string | boolean | null> = {code}) {
  return {role: "assistant" as const, api: "openai-codex-responses" as const, provider: "openai-codex",
    model: "fixture", usage: usage(), stopReason: "toolUse" as const, timestamp: 1,
    content: [{type: "toolCall" as const, id, name, arguments: args}]};
}

export function receipt(id = "call", toolName = "exec") {
  return {role: "toolResult" as const, toolCallId: id, toolName, timestamp: 2, isError: false,
    content: [text("OK"), text("INDEPENDENT SCRIPT PRINT")],
    details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: false, traces: [
      {id: "trace-one", name: "script_alias", status: "done", nativeCallIds: [id + "/1"], input: {value: "reported"},
        result: {content: [text("SAVED CHILD ONLY")], details: {notForRenderer: true}}},
      {id: "trace-two", name: "fixture_fail", status: "error", nativeCallIds: [id + "/2"], input: {},
        error: "CAUGHT CHILD FAILURE"},
    ]},
    nestedCalls: {complete: false, calls: [
      {id: id + "/1", name: "fixture_read", status: "ok" as const, argumentsBytes: 5000, durationMs: 200},
      {id: id + "/2", name: "fixture_fail", status: "error" as const, arguments: {}},
    ]}};
}

export const fixtureTool = (name = "exec", callbacks = {call: vi.fn(), result: vi.fn()}): ExtensionFactory => pi => {
  pi.registerTool({
    name, label: "Fixture code tool", description: "JavaScript computation/tool calls; source ONLY, NO JSON/fences",
    parameters: {type: "object", properties: { code: {type: "string"} }},
    execute: async () => { throw new Error("Rendering must not execute a tool"); },
    renderCall(_args, _theme, ctx) {
      callbacks.call(ctx.state);
      if (ctx.state.showSource) return new Text("SOURCE CONTROL\n" + code, 0, 0);
      return new MouseRegion(new Text("SOURCE CONTROL", 0, 0), event => {
        if (event.type !== "click") return undefined;
        ctx.state.showSource = true;
        ctx.invalidate();
        return {handled: true};
      });
    },
    renderResult(_result, _options, _theme, ctx) {
      callbacks.result(ctx.state);
      return new Text("PROVIDER AGGREGATE RESULT", 0, 0);
    },
  });
};

export function click(component: Component, label: string, width = 100) {
  const lines = component.render(width).map(stripTerminalSequences);
  const y = lines.findIndex(line => line.includes(label));
  expect(y, lines.join("\n")).toBeGreaterThanOrEqual(0);
  expect(component.handleMouse?.({
    type: "click", button: "left", x: 2, y, width, height: lines.length,
    screenX: 2, screenY: y, shift: false, ctrl: false, alt: false,
  })).toMatchObject({handled: true});
}

export function openItems(h: Awaited<ReturnType<typeof compactionFixture>>, ...labels: string[]) {
  for (const label of labels) {
    h.render();
    const scope = h.mode.chatContainer.children.find(child => child.render(100).some(line =>
      /[▸▾] (?:Ran code|Run code|Yielded)/.test(stripTerminalSequences(line))))!;
    click(scope, label);
  }
}

export type HostFixture = Awaited<ReturnType<typeof compactionFixture>>;

export function kittyFrame(h: HostFixture) {
  const lines = h.mode.chatContainer.render(100);
  const images: string[] = [];
  let payload = "";
  for (const chunk of lines.join("").matchAll(/\x1b_G([^;\x1b]+);([A-Za-z0-9+/=]+)\x1b\\/g)) {
    payload += chunk[2];
    if (chunk[1]!.split(",").includes("m=1")) continue;
    images.push(payload);
    payload = "";
  }
  expect(payload).toBe("");
  return {text: lines.map(stripTerminalSequences).join("\n"), images};
}
