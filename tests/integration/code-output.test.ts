import { expect, it, vi } from "vitest";
import { ToolExecutionComponent, VERSION, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, Text } from "@earendil-works/pi-tui";
import { click, declaration, fixtureTool, kittyFrame, openItems, receipt, savedCodeFixture, text } from "./fixtures/saved-code.js";

const legacy = VERSION === "0.85.1";

it.each(["flat", "items"] as const)("keeps native padding and literal indentation in reopened %s output", async codeLayout => {
  const h = await savedCodeFixture({codeLayout, groupingStyle: "none", extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const indented = "    INDENTED";
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage({...receipt(), content: [text("  SCRIPT\n" + indented)]});
  h.draw();
  h.mode.setToolsExpanded(true);

  const check = (pad: number) => {
    const lines = h.lines();
    expect(lines).toContain(" ".repeat(pad) + "SAVED CHILD ONLY");
    expect(lines).toContain(" ".repeat(pad) + "  SCRIPT");
    expect(lines).toContain(" ".repeat(pad) + indented);
  };
  check(legacy ? 1 : 0);
  h.mode.outputPad = 3;
  h.mode.chatContainer.invalidate();
  const pad = legacy ? 1 : 3;
  check(pad);
  const fit = indented.length + 2 * pad;
  expect(h.lines(fit)).toContain(" ".repeat(pad) + indented);
  expect(h.lines(fit - 1)).not.toContain(" ".repeat(pad) + indented);
  h.mode.setToolsExpanded(false);
  expect(h.render()).not.toMatch(/SAVED CHILD ONLY|INDENTED/);
  h.mode.setToolsExpanded(true);
  check(pad);
  h.mode.ui.invalidate();
  check(pad);
});

const gif = {type: "image" as const, mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="};

it.each(["flat", "items"] as const)("keeps the request and image through a temporary history gap (%s)", async codeLayout => {
  const caps = getCapabilities(), requestRender = vi.fn();
  setCapabilities({...caps, images: "kitty"});
  const update = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
  try {
    let title = "INITIAL", invalidate: () => void;
    const states = new Set();
    const reader: ExtensionFactory = pi => pi.registerTool({
      name: "fixture_read", label: "Read", description: "Read an image",
      parameters: {type: "object", properties: {path: {type: "string"}}},
      execute: async () => { throw new Error("Rendering must not execute a tool"); },
      renderCall(_args, _theme, ctx) {
        states.add(ctx.state); invalidate = ctx.invalidate;
        return new Text("REQUEST " + title, 0, 0);
      },
    });
    const h = await savedCodeFixture({codeLayout, showCodeSections: false, requestRender, groupingStyle: "none",
      extraTools: ["exec", "fixture_read"], beforeProduct: [fixtureTool(), reader]});
    const saved = receipt();
    h.manager.appendMessage(declaration("call"));
    h.manager.appendMessage({...saved, nestedCalls: {complete: true, calls: [
      {id: "call/1", name: "fixture_read", status: "ok", arguments: {path: "a.gif"}},
    ]}, details: {...saved.details, traces: [{...saved.details.traces[0]!, result: {content: [gif]}}]}});
    h.draw(); h.mode.setToolsExpanded(true);
    expect(h.render()).toContain("REQUEST INITIAL");
    requestRender.mockClear();
    title = "ACTIVE"; invalidate!();
    expect(requestRender).toHaveBeenCalledOnce();
    const opened = kittyFrame(h);
    expect(opened.text).toContain("REQUEST ACTIVE");
    if (legacy) expect(opened.images).toEqual([]);

    // Wait for Pi’s conversion callback even when it must not reach the outer UI.
    const child = update.mock.contexts.find(tool => tool instanceof ToolExecutionComponent &&
      Reflect.get(tool, "toolCallId") === "call/1")!;
    const paint = vi.spyOn(Reflect.get(child, "ui"), "requestRender");
    const read = vi.spyOn(h.manager, "getEntry").mockImplementation(() => { throw Error("history unavailable"); });
    try {
    h.mode.chatContainer.invalidate();
      expect(h.render()).not.toContain("REQUEST ACTIVE");
      title = "RECOVERED"; requestRender.mockClear();
      // A warm transcoder has no outstanding callback. Invalidate the renderer directly instead.
      if (opened.images.length) invalidate!();
      else await vi.waitFor(() => expect(paint).toHaveBeenCalled());
      expect(requestRender).not.toHaveBeenCalled();
    } finally { read.mockRestore(); paint.mockRestore(); }
    h.mode.chatContainer.invalidate();
    const restored = kittyFrame(h);
    expect(restored.text).toContain("REQUEST RECOVERED");
    expect(restored.images).toEqual([expect.stringMatching(/^iVBOR/)]);
    expect(states.size).toBe(1);
  } finally { update.mockRestore(); setCapabilities(caps); }
});

for (const codeLayout of ["flat", "items"] as const) {
  it.each([true, false])("paints a converted image in " + codeLayout + " without an unrelated refresh (script sections: %s)", async showCodeSections => {
    const caps = getCapabilities();
    setCapabilities({...caps, images: "kitty"});
    try {
      const requestRender = vi.fn();
      const h = await savedCodeFixture({codeLayout, showCodeSections, requestRender, groupingStyle: "none",
        extraTools: ["exec"], beforeProduct: [fixtureTool()]});
      const saved = receipt(), [first, second] = saved.details.traces;
      h.manager.appendMessage(declaration("call"));
      h.manager.appendMessage({...saved, content: [text("SCRIPT PRINT"), gif], details: {...saved.details,
        traces: [{...first!, emittedImages: [{contentIndex: 1, imageIndex: 0}]}, second!]}});
      h.draw();
      h.render();
      if (legacy) {
        // Let the original card finish its own conversion before opening a separate body.
        requestRender.mockClear();
        await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());
      }
      if (codeLayout === "items") openItems(h, "▸ Ran code");
      const script = codeLayout === "flat" ? "Script details" : "Script output";
      const target = showCodeSections ? script : "fixture_read";
      click(h.mode.chatContainer, "▸ " + target);
      const opened = kittyFrame(h);
      expect(opened.text).toContain(showCodeSections ? "SCRIPT PRINT" : "SAVED CHILD ONLY");
      if (legacy) expect(opened.images).toEqual([]);
      if (!opened.images.length) {
        requestRender.mockClear();
        await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());
        if (legacy) expect(requestRender).toHaveBeenCalledOnce();
      }
      const converted = kittyFrame(h);
      expect(converted.images).toEqual([expect.stringMatching(/^iVBOR/)]);
      click(h.mode.chatContainer, "▾ " + target);
      expect(kittyFrame(h).images).toEqual([]);
      click(h.mode.chatContainer, "▸ " + target);
      expect(kittyFrame(h).images).toEqual(converted.images);
    } finally { setCapabilities(caps); }
  });
}
