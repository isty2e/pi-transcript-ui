import {afterEach, describe, expect, it, vi} from "vitest";
import {initTheme, ToolExecutionComponent, type ToolRenderers} from "@earendil-works/pi-coding-agent";
import {Box, Container, MouseRegion, Spacer, Text, getCapabilities, setCapabilities, stripTerminalSequences, type Component} from "@earendil-works/pi-tui";
import {png} from "./fixtures/png.js";
import {recoverActivityBody} from "../src/codemode/activity-body.js";
import {inlineNativeToolBody} from "../src/native-tool-body.js";

initTheme();
const originalCapabilities = getCapabilities();
afterEach(() => setCapabilities(originalCapabilities));
const image = png();

function host(definition?: ToolRenderers) {
  return new ToolExecutionComponent("fixture", "actual", {}, {outputPad: 0}, definition,
    {requestRender() {}} as never, "/tmp");
}

describe("native tool body mounting", () => {
  it.each(["default", "self"] as const)("removes the native separator but keeps renderer blanks in the %s shell", renderShell => {
    const native = host({renderShell, renderCall: () => new Text("\nCALL", 0, 0), renderResult: () => new Text("RESULT", 0, 0)});
    native.updateResult({content: [{type: "text", text: "DATA"}], isError: false});
    const expected = native.render(80), body = inlineNativeToolBody(native, native);
    const lines = body.render(80);
    expect(lines).toEqual(expected.slice(1));
    if (renderShell === "self") expect(stripTerminalSequences(lines[0]!).trim()).toBe("");
    expect(body.children.flatMap(child => child.render(80))).toEqual(lines);
    expect(native.render(80)).toEqual(expected);
  });

  it.each(["default", "self"] as const)("maps displayed result clicks into the original %s host", renderShell => {
    const native = host({renderShell, renderCall: () => new Text("CALL", 0, 0), renderResult: () => new Text("RESULT", 0, 0)});
    native.setExpanded(true); native.updateResult({content: [], isError: false});
    const body = inlineNativeToolBody(native, native), lines = body.render(80);
    const y = lines.findIndex(line => stripTerminalSequences(line).trim() === "RESULT");
    expect(y).toBeGreaterThanOrEqual(0);
    const x = stripTerminalSequences(lines[y]!).indexOf("RESULT");
    body.handleMouse?.({type: "click", button: "left", x, y, width: 80, height: lines.length,
      screenX: x, screenY: y, shift: false, alt: false, ctrl: false});
    expect(Reflect.get(native, "expanded")).toBe(false);
  });

  it("keeps the enclosing action when a custom layout is passive at capture, even if measurement adds a button", () => {
    for (const button of ["none", "painted", "current", "measurement"]) {
      const label = new Text("RESULT", 0, 0), clicked = vi.fn(() => ({handled: true}));
      const control = new MouseRegion(label, clicked);
      const panel = new class extends Box {
        override render(width: number) {
          const measuring = width < 60;
          const measuredButton = measuring && button === "measurement";
          this.children[0] = measuredButton || !measuring && button === "painted" ? control : label;
          const rows = super.render(width);
          this.children[0] = measuredButton || !measuring && button === "current" ? control : label;
          return [...rows].reverse();
        }
      }(0, 0);
      panel.addChild(label);
      panel.addChild(new Text("SECOND", 0, 0));
      const native = host({renderResult: () => panel});
      native.setExpanded(true); native.updateResult({content: [], isError: false});
      const body = inlineNativeToolBody(native, native), lines = body.render(80).map(stripTerminalSequences);
      const y = lines.findIndex(line => line.includes("RESULT"));
      expect(y).toBeGreaterThanOrEqual(0);
      const x = lines[y]!.indexOf("RESULT");
      body.measure(52);
      expect(panel.children[0]).toBe(button === "measurement" ? control : label);
      body.handleMouse?.({type: "click", button: "left", x, y, width: 80, height: lines.length,
        screenX: x, screenY: y, shift: false, alt: false, ctrl: false});
      expect(clicked, button).not.toHaveBeenCalled();
      expect(Reflect.get(native, "expanded"), button).toBe(button === "painted" || button === "current");
    }
  });

  it("keeps the inline gap consistent while native lines are cached and the shell is rebuilt", () => {
    const shell = new Container();
    shell.addChild(new Spacer(1));
    shell.addChild(new Text("BODY", 0, 0));
    let cached: readonly string[] | undefined;
    const body = inlineNativeToolBody(shell, {
      get children() { return shell.children; },
      render: width => cached ?? shell.render(width),
      invalidate() {},
    });
    const before = body.render(80);
    expect(before).toHaveLength(1);

    cached = shell.render(80);
    shell.clear();
    body.onCompact();
    expect(body.render(80)).toEqual(before);

    cached = undefined;
    shell.addChild(new Spacer(1));
    shell.addChild(new Text("BODY", 0, 0));
    expect(body.render(80)).toEqual(before);
  });

  it("leaves stale wheels to Pi and keeps a rejected press off the replacement after repaint", () => {
    const native = host({renderCall: () => new Text("FIRST\nSECOND", 0, 0)});
    const body = inlineNativeToolBody(native, native);
    const parent = new Container();
    parent.addChild(body);
    expect(parent.render(80).length).toBeGreaterThan(1);
    const clicked = vi.fn(), replacement: Component[] = [new Spacer(1), {
      render: () => ["FOREIGN"], invalidate() {}, handleMouse: clicked,
    }];
    native.children = replacement;
    expect(body.children).toBe(replacement);
    const point = {x: 0, y: 1, width: 80, height: 2, screenX: 0, screenY: 1, shift: false, alt: false, ctrl: false};
    expect(body.handleMouse?.({...point, type: "wheel", button: "none", wheelDelta: -1})).toBeUndefined();
    const click = {...point, type: "click", button: "left"} as const;
    body.handleMouse?.(click);
    const press = parent.handleMouse({...click, type: "press"});
    expect(press?.handled).toBe(true);
    expect(parent.render(80)).toEqual(["", "FOREIGN"]);
    press!.target.component.handleMouse?.({...click, type: "release"});
    press!.target.component.handleMouse?.(click);
    expect(clicked).not.toHaveBeenCalled();
    body.handleMouse?.(click);
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("requires a current-width paint after invalidation before native result input", () => {
    const native = host({renderShell: "self", renderCall: () => new Text("CALL", 0, 0),
      renderResult: () => new Text("RESULT", 0, 0)});
    native.setExpanded(true); native.updateResult({content: [], isError: false});
    const body = inlineNativeToolBody(native, native), lines = body.render(80);
    const y = lines.findIndex(line => stripTerminalSequences(line).trim() === "RESULT");
    const x = stripTerminalSequences(lines[y]!).indexOf("RESULT");
    const event = {type: "click" as const, button: "left" as const, x, y, width: 80, height: lines.length,
      screenX: x, screenY: y, shift: false, alt: false, ctrl: false};
    body.handleMouse?.({...event, width: 40}); expect(Reflect.get(native, "expanded")).toBe(true);
    body.invalidate(); body.handleMouse?.(event); expect(Reflect.get(native, "expanded")).toBe(true);
    body.render(80); body.handleMouse?.(event); expect(Reflect.get(native, "expanded")).toBe(false);
  });

  it("does not guess that an arbitrary empty leading child is native spacing", () => {
    const native = new Container(); native.addChild(new Text("", 0, 0)); native.addChild(new Text("CONTENT", 0, 0));
    const expected = native.render(80), body = inlineNativeToolBody(native, native);
    expect(body.render(80)).toEqual(expected); expect(body.children).toBe(native.children);
  });

  it.each([false, true])("keeps image-only self spacing and native bytes (text: %s)", text => {
    setCapabilities({...originalCapabilities, images: "kitty"});
    const native = host({renderShell: "self", renderCall: () => new Text(text ? "CALL" : "", 0, 0),
      renderResult: () => new Text("", 0, 0)});
    native.updateResult({content: [image], isError: false});
    const expected = native.render(80), body = inlineNativeToolBody(native, native), lines = body.render(80);
    expect(lines).toEqual(text ? expected.slice(1) : expected);
    expect(lines.some(line => line.includes("\x1b_G"))).toBe(true);
    expect(body.children.flatMap(child => child.render(80))).toEqual(lines);
  });

  it("exposes no phantom descendants for an empty native self body", () => {
    const native = host({renderShell: "self", renderCall: () => new Text("", 0, 0)});
    native.updateResult({content: [], isError: false});
    const body = inlineNativeToolBody(native, native);
    expect(body.render(80)).toEqual([]); expect(body.children).toEqual([]);
  });
});

describe("activity body mouse recovery", () => {
  const point = {x: 0, y: 0, width: 80, height: 1, screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false};
  const wheel = {...point, type: "wheel", button: "none", wheelDelta: -2} as const;

  function mounted(handleMouse: NonNullable<Component["handleMouse"]>) {
    const fallback = vi.fn(() => ({handled: true}));
    const mount = (handler: typeof handleMouse) => () => ({
      children: [], render: () => ["BODY"], invalidate() {}, setExpanded() {}, appearance() {}, handleMouse: handler,
    });
    const body = recoverActivityBody({
      mounts: {selected: mount(handleMouse), generic: mount(fallback)},
      expanded: true, owned: () => true, invalidate() {},
      appearance: {outputPad: 0, showImages: true, imageWidthCells: 80},
    });
    const parent = new Container();
    parent.addChild(body);
    parent.render(80);
    return {body, parent, fallback};
  }

  it("allows viewport scrolling before delivery but not after a wheel handler fails", () => {
    const handler = vi.fn(() => { throw Error("after scrolling"); });
    const {body, parent, fallback} = mounted(handler);
    body.suspend(true);
    expect(parent.handleMouse(wheel)).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    body.suspend(false);
    expect(parent.handleMouse(wheel)?.handled).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    parent.render(80);
    expect(fallback).not.toHaveBeenCalled();
    expect(parent.handleMouse(wheel)?.handled).toBe(true);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("does not complete a failed press on the fallback body", () => {
    const {parent, fallback} = mounted(() => { throw Error("during press"); });
    const click = {...point, type: "click", button: "left"} as const;
    const press = parent.handleMouse({...click, type: "press"});
    expect(press?.handled).toBe(true);
    parent.render(80);
    press!.target.component.handleMouse?.({...click, type: "release"});
    press!.target.component.handleMouse?.(click);
    expect(fallback).not.toHaveBeenCalled();
    parent.handleMouse(click);
    expect(fallback).toHaveBeenCalledOnce();
  });
});
