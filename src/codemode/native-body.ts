import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import { inlineNativeToolBody } from "../native-tool-body.ts";
import { bindSurface, guard, noteShellUpdate } from "../transcript/pointer/target.ts";
import { consumeMouse, type DisclosureTarget } from "../navigation.ts";
import { syncNativeOutputPad, type NativeToolComponent, type NativeToolAppearance as Appearance, type DisplayTool } from "../transcript/native-tool.ts";
import type { RetainedChildRequest, PreviewContent } from "./model.ts";
import { copyNative } from "./retained-json.ts";
import { recoverActivityBody, type BodyMounts, type BodyRecovery, type BodyAttempt, type CompletedInput,
  type CompletedBody, type MountedBody } from "./activity-body.ts";

type BodyConstructor = new (name: string, id: string, args: unknown, options: Appearance, definition: ToolRenderers | undefined,
  ui: { requestRender(): void }, cwd?: string) => DisplayTool;
type CardResult = NonNullable<NativeToolComponent["result"]>;
type NativeBodySource =
  | { readonly kind: "tool"; readonly input: CompletedInput; readonly definition: ToolRenderers | undefined; inlineOutput(): boolean }
  | { readonly kind: "retained-request"; readonly request: RetainedChildRequest; readonly definition: ToolRenderers;
      readonly result: CardResult; inlineOutput(): boolean }
  | { readonly kind: "text"; readonly result: CardResult; renderRequest?(): Component | undefined };
export interface BodyControls {
  setExpanded(value: boolean): void;
  invalidate(): void;
}
export interface ToolBodyControls extends BodyControls {
  readonly showScriptSections: boolean;
  readonly target: DisclosureTarget;
  hit(eligible: () => boolean): boolean;
  previewFailed(): boolean;
  inlineOutput(): boolean;
  hasRequest?(): boolean;
  savedRequestFallback?(): Component | undefined;
}
interface BodyMountOptions extends BodyControls {
  readonly expanded: boolean;
  readonly appearance: Appearance;
  active(): boolean;
  blocked?(): boolean;
  fail?(): void;
}

function invokeRenderer(attempt: BodyAttempt, last: Component | undefined, render: () => Component) {
  if (!attempt.permitted()) {
    // Throwing makes Pi discard lastComponent. Keep its slot during an
    // interrupted refresh, but never render it while access is blocked.
    if (last && attempt.blocked()) return last;
    throw new Error("Child renderer no longer active");
  }
  try { return render(); }
  catch (error) { attempt.fail(); throw error; }
}

function observedRenderers(definition: ToolRenderers, attempt: BodyAttempt, input?: CompletedInput): ToolRenderers {
  const {renderShell, renderCall, renderResult} = definition;
  // Pi forwards only content and details to renderResult. Preserve the other
  // verified report on the same child, never on a retained request or preview.
  const value = input?.result.structuredContent;
  const observed: ToolRenderers = renderShell === undefined ? {} : {renderShell};
  if (renderCall) observed.renderCall = (args, theme, ctx) =>
    invokeRenderer(attempt, ctx.lastComponent, () => renderCall(args, theme, ctx));
  if (renderResult && input) observed.renderResult = (result, options, theme, ctx) =>
    invokeRenderer(attempt, ctx.lastComponent, () => renderResult(value === undefined ? result :
      {...result, structuredContent: value as NonNullable<typeof result.structuredContent>}, options, theme, ctx));
  return observed;
}

function inlineTextFrame(host: DisplayTool) {
  const native = host.children[1] as Box | undefined;
  if (!native || !Array.isArray(native.children)) throw new Error("Native output frame unavailable");

  const padding = (): number => {
    const pad: unknown = Reflect.get(host, "outputPad") ?? Reflect.get(native, "paddingX");
    if (typeof pad !== "number") throw new Error("Native output padding unavailable");
    return pad;
  };
  let pad = padding();
  const frame = new Box(pad, 0);
  host.children[1] = frame;
  return () => {
    frame.children = native.children;
    const next = padding();
    if (next !== pad) { frame.setPaddingX(next); pad = next; }
  };
}

export class NativeCodeBodies {
  constructor(private readonly parent: NativeToolComponent) {}

  text(result: CardResult, owned: () => boolean, expanded: boolean, appearance: Appearance, controls: BodyControls,
    handoff: () => boolean): CompletedBody {
    let active = true, suspended = false;
    const body = this.mountBody({kind: "text", result}, {...controls,
      active: () => active && !suspended && owned(), expanded, appearance,
    });
    const permitted = () => active && !suspended && owned() && handoff() && owned();
    let withheld = false;
    const allow = (type: Parameters<NonNullable<Component["handleMouse"]>>[0]["type"]) =>
      type !== "press" && type !== "click" || !withheld && permitted();
    const completed: CompletedBody = {
      get children() { return withheld ? [] : body.children; },
      get withheld() { return withheld; },
      render(width, measuring) {
        withheld = !permitted() || !!body.refresh?.(false) && !permitted();
        return withheld ? [] : body.render(width, measuring);
      },
      handleMouse: event => allow(event.type) ? body.handleMouse?.(event) : consumeMouse(event),
      invalidate: body.invalidate, setExpanded: body.setExpanded, appearance: body.appearance,
      suspend(value) { suspended = value; },
      dispose() { active = false; suspended = true; },
    };
    bindSurface(completed, (width, height, capture) => {
      const inner = capture.component(body, width, height);
      return event => guard(inner, () => allow(event.type))(event);
    });
    return completed;
  }

  child(renderer: ToolRenderers | null | undefined, tool: CompletedInput | undefined, preview: (() => PreviewContent | undefined) | undefined,
    recovery: BodyRecovery, expanded: boolean, appearance: Appearance, controls: ToolBodyControls): CompletedBody {
    const mounts: BodyMounts = {};
    const selected = renderer ?? undefined;
    if (tool) {
      const mountTool = (attempt: BodyAttempt, definition: ToolRenderers | undefined) => {
        // Each attempt owns its writable input, even after a renderer mutates it and throws.
        const args = copyNative(tool.args), result = copyNative(tool.result);
        if (!args || !result) return undefined;
        const input = {...tool, args, result: {...result, isError: tool.result.isError, durationMs: tool.result.durationMs}};
        return this.mountBody({kind: "tool", input, inlineOutput: controls.inlineOutput,
          definition: definition && observedRenderers(definition, attempt, input)},
          {...attempt, setExpanded: controls.setExpanded});
      };
      if (selected && !tool.genericOnly) mounts.selected = attempt => mountTool(attempt, selected);
      mounts.generic = attempt => mountTool(attempt, undefined);
    }

    if (preview) {
      const visiblePreview = (saved: PreviewContent): CardResult => ({
        content: !controls.showScriptSections && saved.withEmittedImages ? saved.withEmittedImages : saved.content,
        details: {}, isError: controls.previewFailed(),
      });
      const mountSaved = (attempt: BodyAttempt, source: NativeBodySource) =>
        this.mountBody(source, {...attempt, setExpanded: controls.setExpanded});
      const renderCall = selected?.renderCall, renderShell = selected?.renderShell;
      if (controls.savedRequestFallback && renderCall) mounts.retained = attempt => {
        const saved = preview();
        if (!saved?.retainedRequest) return undefined;
        const request = saved.retainedRequest;
        const args = copyNative(request.args);
        if (!args) return undefined;

        // The call renderer gets the recorded arguments. Pi displays the saved reply
        // as text/media; it is not passed to the tool's result renderer.
        const result = {...visiblePreview(saved), durationMs: request.durationMs};
        return mountSaved(attempt, {kind: "retained-request", request: {...request, args}, result,
          definition: observedRenderers({renderCall, ...(renderShell === undefined ? {} : {renderShell})}, attempt),
          inlineOutput: controls.inlineOutput});
      };
      mounts.text = attempt => {
        const saved = preview(), request = controls.savedRequestFallback;
        if (!saved || !saved.content.length && !controls.hasRequest?.()) return undefined;
        return mountSaved(attempt, {kind: "text", result: visiblePreview(saved),
          ...(request ? {renderRequest: () => ({render: width => request()?.render(width) ?? [], invalidate() {}})} : {})});
      };
    }

    return recoverActivityBody({...recovery, mounts, expanded, appearance, invalidate: controls.invalidate,
      pointer: {target: controls.target, hit: () => controls.hit(recovery.owned)}});
  }

  private mountBody(source: NativeBodySource, options: BodyMountOptions): MountedBody {
    const tool = source.kind === "tool" ? source.input : source.kind === "retained-request" ? source.request : undefined;
    const outputName = "pi-transcript-ui:codemode-output";
    const definition = source.kind === "text" ? { renderCall: () => source.renderRequest?.() ?? new Text("", 0, 0) }
      : source.definition;
    const Constructor = this.parent.constructor as unknown as BodyConstructor;
    // Older Pi rebuilds the display and requests a paint after image conversion.
    // An explicit invalidation already reports the rebuild; a bare paint reports none.
    let displayChanged = false;
    const notify = () => {
      displayChanged = false;
      if (options.active()) options.invalidate();
    };
    const ui = { requestRender() { if (displayChanged) notify(); } };
    const host = new Constructor(tool?.name ?? outputName, tool?.id ?? this.parent.toolCallId, tool ? tool.args : {},
      options.appearance, definition, ui, source.kind === "tool" ? source.input.cwd : this.parent.cwd);
    const syncFrame = source.kind === "text" ? inlineTextFrame(host) : undefined;
    const updateDisplay = host.updateDisplay.bind(host);
    const nativeInvalidate = host.invalidate.bind(host), nativeExpanded = host.setExpanded.bind(host);
    // A suspended renderer cannot answer Pi yet. Rebuilding now would replace
    // its controls with a fallback. Invalidation also clears cached image lines.
    let pending: "display" | "invalidate" | undefined;
    host.updateDisplay = () => {
      if (!options.active()) pending ??= "display";
      else {
        if (pending === "display") pending = undefined;
        updateDisplay();
        if (syncFrame) syncFrame();
        else if (definition) noteShellUpdate(host);
      }
      displayChanged = true;
    };
    host.invalidate = () => {
      if (!options.active()) { pending = "invalidate"; notify(); return; }
      pending = undefined;
      try { nativeInvalidate(); }
      catch (error) {
        if (!options.fail) throw error;
        options.fail(); return;
      }
      notify();
    };
    const result = source.kind === "tool" ? source.input.result : source.result;
    if (options.active()) host.updateResult(result, false);
    if (options.active()) nativeExpanded(options.expanded);
    host.setExpanded = value => { if (options.active()) options.setExpanded(value); };
    const body = inlineNativeToolBody(host, {
      get children() { return host.children; }, render: width => host.render(width),
      handleMouse: event => host.handleMouse?.(event), invalidate: () => host.invalidate(),
    }, source.kind === "text" ? undefined : source.inlineOutput);
    const mounted: MountedBody = {
      usesRequestFallback: source.kind === "text" && !!source.renderRequest,
      get children() { return options.active() ? body.children : []; },
      refresh(resume) {
        if (!options.active() || !pending && !resume) return false;
        if (pending === "invalidate") { pending = undefined; nativeInvalidate(); }
        else host.updateDisplay();
        return true;
      },
      render: (width, measuring) => {
        if (!options.active() || options.blocked?.()) return [];
        if (measuring) return body.measure(width);
        displayChanged = false;
        return body.render(width);
      },
      handleMouse: event => options.active() ? body.handleMouse?.(event) : consumeMouse(event),
      invalidate: () => body.invalidate(),
      setExpanded(value) {
        if (!options.active()) return;
        // The outer row hides the whole preview or script output. Keep Pi's full text behind
        // the fold instead of rebuilding a shortened reply that nobody sees.
        if (source.kind !== "tool" && (!value || host.expanded)) return;
        nativeExpanded(value);
      },
      appearance(value) {
        if (options.active() && Reflect.get(host, "showImages") !== value.showImages) host.setShowImages(value.showImages);
        if (options.active() && Reflect.get(host, "imageWidthCells") !== value.imageWidthCells) host.setImageWidthCells(value.imageWidthCells);
        if (options.active()) syncNativeOutputPad(host, value.outputPad);
      },
    };
    bindSurface(mounted, (width, height, capture) => guard(capture.component(body, width, height), options.active));
    return mounted;
  }
}
