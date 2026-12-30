import * as Pi from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { ExpansionCommand } from "../navigation.ts";
import { isRecord } from "../intent.ts";
import { inlineNativeToolBody, toolActions } from "../native-tool-body.ts";
import { bindRestore, contentChanged, noteCompaction, noteCopy, noteProduction } from "./pointer/compaction.ts";
import { noteShellUpdate } from "./pointer/target.ts";
import { NativeMethods, combineCleanup, propertyDescriptor, restoreDescriptor, restoreIfOwned, type CleanupOutcome } from "./hooks.ts";

/** Structural boundary for the actual Pi instance, not a locally imported class. */
export interface NativeToolComponent extends Component {
  children: Component[];
  toolName: string;
  toolCallId: string;
  args: unknown;
  cwd?: string;
  toolDefinition?: { parameters?: unknown };
  result?: { role?: string; terminate?: boolean; content?: unknown; isError?: boolean; details?: unknown; structuredContent?: unknown; durationMs?: unknown };
  expanded: boolean;
  isPartial: boolean;
  readonly argsComplete?: boolean;
  readonly argsPending?: boolean;
  readonly executionStarted?: boolean;
  updateDisplay(): void;
  setExpanded(expanded: boolean): void;
  updateArgs(args: unknown): void;
  updateResult(result: unknown, isPartial?: boolean): void;
  addChild(child: Component): void;
  removeChild(child: Component): void;
  clear(): void;
}

export function isTool(value: Component): value is NativeToolComponent {
  const c = value as Partial<NativeToolComponent>;
  return typeof c.toolName === "string" && typeof c.toolCallId === "string" &&
    typeof c.expanded === "boolean" && typeof c.isPartial === "boolean" &&
    typeof c.setExpanded === "function" && typeof c.updateDisplay === "function" &&
    typeof c.updateArgs === "function" && typeof c.updateResult === "function" &&
    typeof c.addChild === "function" && typeof c.removeChild === "function" && typeof c.clear === "function";
}

export function matchesToolId(child: Component, ids: ReadonlySet<string>): child is NativeToolComponent {
  const id = (child as Partial<NativeToolComponent>).toolCallId;
  return typeof id === "string" && ids.has(id) && isTool(child);
}

export interface NativeToolAppearance { showImages: boolean; imageWidthCells: number; outputPad: number }
export interface DisplayTool extends NativeToolComponent {
  setOutputPad?(value: number): void;
  setShowImages(value: boolean): void;
  setImageWidthCells(value: number): void;
}

function renderable(value: unknown): value is Component {
  return isRecord(value) && typeof value.render === "function" && typeof value.invalidate === "function";
}

export function nativeCall(tool: NativeToolComponent): Component | undefined {
  const value: unknown = Reflect.get(tool, "callRendererComponent");
  return renderable(value) ? value : undefined;
}

export function setNativeOutputPad(tool: NativeToolComponent, value: number): void {
  const parent = tool as DisplayTool;
  if (parent.setOutputPad === undefined && !("outputPad" in parent)) return;
  if (!parent.setOutputPad) throw new Error("Native output padding cannot be changed");
  parent.setOutputPad(value);
}

export function syncNativeOutputPad(tool: NativeToolComponent, value: number): void {
  if (Reflect.get(tool, "outputPad") !== value) setNativeOutputPad(tool, value);
}

export function syncNativeAppearance(tool: NativeToolComponent, value: NativeToolAppearance): void {
  const parent = tool as DisplayTool;
  syncNativeOutputPad(parent, value.outputPad);
  if (Reflect.get(parent, "showImages") !== value.showImages) parent.setShowImages(value.showImages);
  if (Reflect.get(parent, "imageWidthCells") !== value.imageWidthCells) parent.setImageWidthCells(value.imageWidthCells);
}

const toolPrototype = Pi.ToolExecutionComponent?.prototype;
const nativeCompact: unknown = toolPrototype && Reflect.get(toolPrototype, "compact");
const nativeToolCopy: unknown = toolPrototype && Reflect.get(toolPrototype, "compactedCopy");
const isToolCompacted: unknown = toolPrototype && Reflect.get(toolPrototype, "isCompacted");
export const observesToolCopies = typeof nativeToolCopy === "function";

interface NativeChildrenAccess {
  readonly enumerable: boolean;
  read(): Component[];
  inspect(): Component[];
  write(children: Component[]): void;
  restoreIfOwned(get: () => Component[], set: (children: Component[]) => void): CleanupOutcome;
}

function captureNativeChildren(tool: NativeToolComponent): NativeChildrenAccess {
  const own = Object.getOwnPropertyDescriptor(tool, "children");
  let read: () => Component[];
  let write: (children: Component[]) => void;
  let restore: () => void;
  let enumerable: boolean;

  if (own) {
    if (!("value" in own) || !own.configurable || !own.writable || !Array.isArray(own.value)) {
      throw new TypeError("Unsupported tool children descriptor");
    }
    let children: Component[] = own.value;
    enumerable = own.enumerable ?? false;
    read = () => children;
    write = next => { children = next; };
    restore = () => Object.defineProperty(tool, "children", { ...own, value: children });
  } else {
    const inherited = propertyDescriptor(tool, "children");
    if (!inherited?.get || !inherited.set) throw new TypeError("Unsupported tool children descriptor");
    const get = inherited.get, set = inherited.set;
    read = () => get.call(tool) as Component[];
    if (!Array.isArray(Reflect.get(tool, "childList") ?? read())) throw new TypeError("Unsupported native children collection");
    enumerable = inherited.enumerable ?? false;
    write = children => { set.call(tool, children); };
    restore = () => restoreDescriptor(tool, "children", undefined);
  }

  return {
    enumerable, read, write,
    inspect: own ? read : () => Reflect.get(tool, "childList") ?? read(),
    restoreIfOwned(get, set) {
      return restoreIfOwned(tool, "children", { configurable: true, enumerable, get, set }, restore);
    },
  };
}

interface ToolPresentation {
  children(): Component[];
  render(width: number): readonly string[];
  handleMouse: NonNullable<Component["handleMouse"]>;
  dirty(): void;
  displayChanged(): void;
  changing(input: "args" | "result" | "progress"): (completed: boolean) => void;
  invalidated(): void;
  expansion(): ExpansionCommand;
  accepts(command: ExpansionCommand): boolean;
  expanded(outermost: boolean, command: ExpansionCommand): void;
  copied(copy: NativeToolComponent): void;
}

/** The host must see its own children throughout a nested update, even when the card is folded. */
export function captureTool(tool: NativeToolComponent) {
  const children = captureNativeChildren(tool);
  const methodKeys = ["render", "invalidate", "updateDisplay", "updateArgs", "updateResult", "handleMouse", "setExpanded", "addChild", "removeChild", "clear"] as const;
  if (!Object.isExtensible(tool) || methodKeys.some((key) => {
    const descriptor = propertyDescriptor(tool, key);
    return descriptor ? !("value" in descriptor) || descriptor.writable !== true ||
      (typeof descriptor.value !== "function" && !(key === "handleMouse" && descriptor.value === undefined))
      : key !== "handleMouse";
  })) throw new Error("Unsupported non-writable tool component; native rendering retained");
  let preserve: (() => boolean) | undefined;
  let nativeDepth = 0;
  let nextExpansion: ExpansionCommand | undefined;
  let active = true;
  const native = <T>(fn: () => T): T => {
    nativeDepth++;
    try { return fn(); } finally { nativeDepth--; }
  };
  const originalRender = tool.render;
  const originalInvalidate = tool.invalidate;
  const originalUpdate = tool.updateDisplay;
  const originalArgs = tool.updateArgs;
  const originalResult = tool.updateResult;
  const originalMouse = tool.handleMouse;
  const originalExpanded = tool.setExpanded;
  const originalAdd = tool.addChild;
  const originalRemove = tool.removeChild;
  const originalClear = tool.clear;
  const methods = new NativeMethods(tool, methodKeys);

  const body = {
    get children() { return children.inspect(); }, inspect: children.inspect,
    render: (width: number) => native(() => {
      const lines = originalRender.call(tool, width);
      if (restorable) noteProduction(tool, width, () => toolActions(tool, width));
      return lines;
    }),
    invalidate: () => native(() => originalInvalidate.call(tool)),
    handleMouse: (event) => native(() => originalMouse?.call(tool, event)),
  } satisfies Component & { readonly children: Component[]; inspect(): Component[] };
  const inlineBody = inlineNativeToolBody(tool, body);
  const nativeTool = Reflect.getPrototypeOf(tool) === toolPrototype;
  const restorable = nativeTool && observesToolCopies && originalRender === toolPrototype.render &&
    originalMouse === toolPrototype.handleMouse && originalUpdate === Reflect.get(toolPrototype, "updateDisplay") &&
    originalExpanded === toolPrototype.setExpanded &&
    ["renderShared", "renderSharedLines", "createResultRegion"].every(key => !Object.hasOwn(tool, key));
  const observeCompaction = () => {
    if (nativeTool && typeof isToolCompacted === "function" && isToolCompacted.call(tool)) {
      noteCompaction(tool);
      inlineBody.onCompact();
    }
  };
  observeCompaction();

  let presentation: ToolPresentation;
  let unbindRestore: (() => void) | undefined;
  const childrenGet = () => nativeDepth > 0 || !active ? children.read() : presentation.children();
  const childrenSet = (next: Component[]) => children.write(next);
  let complete = tool.argsComplete, started = tool.executionStarted;
  function change(input: "args" | "result" | "progress", apply: () => void) {
    const finish = active ? presentation.changing(input) : undefined;
    let completed = false;
    try {
      if (input !== "progress") contentChanged(tool);
      presentation.dirty();
      native(apply);
      completed = true;
    } finally { finish?.(active && completed); }
  }
  const replacements = {
    render: (width: number) => active && !nativeDepth ? presentation.render(width) : body.render(width),
    handleMouse: (event: Parameters<NonNullable<Component["handleMouse"]>>[0]) =>
      active && !nativeDepth ? presentation.handleMouse(event) : body.handleMouse?.(event),
    invalidate() {
      presentation.dirty();
      body.invalidate();
      if (active) presentation.invalidated();
    },
    updateDisplay() {
      const argsComplete = tool.argsComplete, executionStarted = tool.executionStarted;
      if (complete !== argsComplete || started !== executionStarted) {
        complete = argsComplete; started = executionStarted;
        change("progress", () => originalUpdate.call(tool));
      } else {
        // Folds and the first paint after updateArgs only materialize an existing delivery.
        if (!nativeDepth && !tool.argsPending) presentation.dirty();
        native(() => originalUpdate.call(tool));
      }
      if (active && nativeTool && observesToolCopies) noteShellUpdate(tool);
      if (active && !nativeDepth) presentation.displayChanged();
    },
    updateArgs(args: unknown) {
      change("args", () => originalArgs.call(tool, args));
    },
    updateResult(result: unknown, partial?: boolean) {
      change("result", () => originalResult.call(tool, result, partial));
    },
    setExpanded(expanded: boolean) {
      // Consume the intent before Pi can make a nested assignment.
      const command = nextExpansion ?? presentation.expansion();
      nextExpansion = undefined;
      if (active && !presentation.accepts(command)) return;
      native(() => originalExpanded.call(tool, expanded));
      if (active) presentation.expanded(nativeDepth === 0, command);
    },
    addChild: (child: Component) => native(() => originalAdd.call(tool, child)),
    removeChild: (child: Component) => native(() => originalRemove.call(tool, child)),
    clear() {
      native(() => originalClear.call(tool));
      observeCompaction();
    },
  };

  return {
    body, inlineBody,
    isActive: () => active,
    expand(value: boolean, command: ExpansionCommand) {
      // Pi and other wrappers see the ordinary one-argument setter.
      const previous = nextExpansion;
      nextExpansion = command;
      try { tool.setExpanded(value); } finally { nextExpansion = previous; }
    },
    install(view: ToolPresentation): void {
      presentation = view;
      Object.defineProperty(tool, "children", { configurable: true, enumerable: children.enumerable, get: childrenGet, set: childrenSet });
      for (const key of methodKeys) methods.install(key, replacements[key]);
      if (restorable) {
        noteShellUpdate(tool);
        unbindRestore = bindRestore(tool, {
          kind: "tool",
          valid: () => active && methods.owns("render") && methods.owns("handleMouse") && methods.owns("setExpanded") &&
            methods.owns("updateDisplay") && methods.owns("updateArgs") && methods.owns("updateResult"),
          restore: () => native(() => tool.updateDisplay()),
          fold: value => tool.setExpanded(value),
        });
      }

      if (typeof nativeToolCopy === "function" && nativeTool &&
          !Object.hasOwn(tool, "compactedCopy") && Reflect.get(tool, "compactedCopy") === nativeToolCopy) {
        methods.install("compactedCopy", function (this: NativeToolComponent) {
          const copy: NativeToolComponent = nativeToolCopy.call(this);
          if (active && this === tool && copy !== tool) {
            methods.restoreCopy(copy);
            noteCopy(tool, copy);
            view.copied(copy);
          }
          return copy;
        });
      }
    },
    preserve(value: () => boolean): void {
      preserve = value;
      if (methods.has("compact")) return;
      if (methods.has("compactedCopy") && typeof nativeCompact === "function" &&
          !Object.hasOwn(tool, "compact") && Reflect.get(tool, "compact") === nativeCompact) {
        methods.install("compact", function (this: NativeToolComponent): boolean {
          if (active && this === tool && preserve?.()) return false;
          return nativeCompact.call(this);
        });
      }
    },
    release(): CleanupOutcome {
      active = false;
      unbindRestore?.();
      return combineCleanup([methods.release(), children.restoreIfOwned(childrenGet, childrenSet)]);
    },
  };
}
