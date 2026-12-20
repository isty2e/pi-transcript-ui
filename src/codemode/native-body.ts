import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import { inlineNativeToolBody } from "../native-tool-body.ts";
import { bindSurface, guard } from "../transcript/pointer/target.ts";
import { consumeMouse } from "../navigation.ts";
import type { NativeToolComponent, NativeToolAppearance as Appearance, DisplayTool } from "../transcript/native-tool.ts";
import type { RetainedChildRequest, SavedActivityPreview } from "./model.ts";
import { inspectChildResult, RETAINED_CHILD_BYTES, retainJson } from "./retained-json.ts";
import { recoverActivityBody, type ActivityBodyMount, type BodyAttempt, type CompletedInput,
  type CompletedBody, type MountedBody } from "./activity-body.ts";

export interface RendererRegistry {
  getRegisteredToolDefinition(name: string): ToolRenderers | undefined;
}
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
  previewFailed(): boolean;
  inlineOutput(): boolean;
  status(): Component | undefined;
  savedRequestFallback?(): Component | undefined;
}
interface BodyMountOptions extends BodyControls {
  readonly expanded: boolean;
  readonly appearance: Appearance;
  active(): boolean;
  fail?(): void;
}

function watchRenderer<Args extends unknown[], Result>(render: (...args: Args) => Result, attempt: BodyAttempt) {
  return (...args: Args): Result => {
    if (!attempt.active()) throw new Error("Child renderer no longer active");
    try { return render(...args); }
    catch (error) { attempt.fail(); throw error; }
  };
}

function observedRenderers(definition: ToolRenderers, attempt: BodyAttempt, input: CompletedInput): ToolRenderers {
  const {renderShell, renderCall, renderResult} = definition;
  // Pi forwards only content and details to renderResult. Preserve the other
  // verified report on the same child, never on a retained request or preview.
  const value = input.result.structuredContent;
  const selected: ToolRenderers["renderResult"] = renderResult && isRecord(value) ? (result, ...rest) => {
    const report = inspectChildResult(value);
    if (!report) throw new Error("Cannot present a partial child result");
    return renderResult({...result, structuredContent: report}, ...rest);
  } : renderResult;
  return {
    ...(renderShell === undefined ? {} : {renderShell}),
    ...(renderCall ? {renderCall: watchRenderer(renderCall, attempt)} : {}),
    ...(selected ? {renderResult: watchRenderer(selected, attempt)} : {}),
  };
}

/** Renderer attempts consult the source again before using or displaying retained input. */
export class NativeCodeBodies {
  constructor(private readonly parent: NativeToolComponent, private readonly appearance: () => Appearance) {}

  text(result: CardResult, owned: () => boolean, expanded: boolean, controls: BodyControls): CompletedBody {
    let active = true, suspended = false;
    const body = this.mountBody({kind: "text", result}, {...controls,
      active: () => active && !suspended && owned(), expanded, appearance: this.appearance(),
    });
    return Object.assign(body, {
      suspend(value: boolean) { suspended = value; },
      dispose() { active = false; suspended = true; },
    });
  }

  child(mode: RendererRegistry, input: () => CompletedInput | undefined, preview: () => SavedActivityPreview | undefined,
    owned: () => boolean, expanded: boolean, controls: ToolBodyControls): CompletedBody {
    const mounts: ActivityBodyMount[] = [];
    const tool = input();
    const name = tool?.name ?? (controls.savedRequestFallback && preview()?.retainedRequest?.name);
    let selected: ToolRenderers | undefined, selectionFailed = false;
    if (name) {
      try { selected = mode.getRegisteredToolDefinition(name); }
      catch { selectionFailed = true; }
    }

    if (tool) {
      const mountTool = (attempt: BodyAttempt, definition: ToolRenderers | undefined) => {
        const current = input();
        if (current) return this.mountBody({kind: "tool", input: current, inlineOutput: controls.inlineOutput,
          definition: definition && observedRenderers(definition, attempt, current)},
          {...attempt, setExpanded: controls.setExpanded});
        return undefined;
      };
      if (selected) {
        const definition = selected;
        mounts.push(attempt => mountTool(attempt, definition));
      }
      mounts.push(attempt => mountTool(attempt, undefined));
    }

    if (preview()) {
      const visiblePreview = (saved: SavedActivityPreview): CardResult => ({
        content: !controls.showScriptSections && saved.withEmittedImages ? saved.withEmittedImages : saved.content,
        details: {}, isError: controls.previewFailed(),
      });
      const mountSaved = (attempt: BodyAttempt, saved: SavedActivityPreview, source: NativeBodySource) => preview() === saved
        ? this.mountBody(source, {...attempt, active: () => attempt.active() && preview() === saved,
          setExpanded: controls.setExpanded})
        : undefined;
      const renderCall = selected?.renderCall, renderShell = selected?.renderShell;
      if (controls.savedRequestFallback && renderCall) mounts.push(attempt => {
        const saved = preview(), request = saved?.retainedRequest;
        if (!saved || !request) return undefined;
        const args = retainJson(request.args, {bytes: RETAINED_CHILD_BYTES});
        if (!isRecord(args)) return undefined;

        // The call renderer gets the recorded arguments. Pi displays the saved reply
        // as text/media; it is not passed to the tool's result renderer.
        const result = {...visiblePreview(saved), durationMs: request.durationMs};
        return mountSaved(attempt, saved, {kind: "retained-request", request: {...request, args}, result,
          definition: {renderCall: watchRenderer(renderCall, attempt), ...(renderShell === undefined ? {} : {renderShell})},
          inlineOutput: controls.inlineOutput});
      });
      mounts.push(attempt => {
        const saved = preview();
        if (!saved) return undefined;
        const fallback = controls.savedRequestFallback?.();
        if (!saved.content.length && !fallback) return undefined;
        return mountSaved(attempt, saved, {kind: "text", result: visiblePreview(saved),
          ...(fallback ? {renderRequest: () => fallback} : {})});
      });
    }

    return recoverActivityBody({mounts, owned, expanded, appearance: this.appearance(), selectionFailed,
      status: controls.status, invalidate: controls.invalidate});
  }

  private mountBody(source: NativeBodySource, options: BodyMountOptions): MountedBody {
    const tool = source.kind === "tool" ? source.input : source.kind === "retained-request" ? source.request : undefined;
    const outputName = "pi-transcript-ui:codemode-output";
    const definition = source.kind === "text" ? { renderCall: () => source.renderRequest?.() ?? new Text("", 0, 0) }
      : source.definition;
    const Constructor = this.parent.constructor as unknown as BodyConstructor;
    const notify = () => { if (options.active()) options.invalidate(); };
    const host = new Constructor(tool?.name ?? outputName, tool?.id ?? this.parent.toolCallId, tool ? tool.args : {},
      options.appearance, definition, { requestRender: notify }, this.parent.cwd);
    if (source.kind === "text") {
      const nativeFrame = host.children[1] as Box | undefined;
      if (!nativeFrame || !Array.isArray(nativeFrame.children) || typeof nativeFrame.setPaddingX !== "function")
        throw new Error("Native output frame unavailable");

      const displayFrame = new Box(0, 0), updateDisplay = host.updateDisplay.bind(host);
      host.children[1] = displayFrame;
      host.updateDisplay = () => {
        updateDisplay();
        const outputPad: unknown = Reflect.get(host, "outputPad");
        if (typeof outputPad !== "number") throw new Error("Native output padding unavailable");

        displayFrame.children = nativeFrame.children;
        displayFrame.setPaddingX(outputPad);
      };
    }
    const nativeInvalidate = host.invalidate.bind(host), nativeExpanded = host.setExpanded.bind(host);
    host.invalidate = () => {
      if (!options.active()) return;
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
      get children() { return options.active() ? body.children : []; }, render: width => options.active() ? body.render(width) : [],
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
        if (options.active() && Reflect.get(host, "outputPad") !== value.outputPad) host.setOutputPad(value.outputPad);
      },
    };
    bindSurface(mounted, (width, height, capture) => guard(capture.component(body, width, height), options.active));
    return mounted;
  }
}
