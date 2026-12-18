import { Box, MouseRegion, type Component } from "@earendil-works/pi-tui";
import { isNativeBlockSpacer } from "./block-boundary.ts";
import { consumeMouse } from "./navigation.ts";
import { data, nativeChildren, passive, placement } from "./transcript/pointer/frame.ts";
import { bindSurface, guard, leaf, shellChild, type Surface, type SurfaceCapture } from "./transcript/pointer/target.ts";
import { restorable, type Span } from "./transcript/pointer/compaction.ts";

export type NativeToolBody = Component & { readonly children: Component[]; inspect?(): readonly Component[] };

interface BodyFrame {
  readonly width: number;
  readonly rawChildren: readonly Component[];
  readonly children: Component[];
  readonly top: number;
}

function readSeparator(first: Component | undefined): Component | undefined {
  return isNativeBlockSpacer(first) ? first : undefined;
}

// Pi's own call, result and fallback regions share one fold command.
// Renderer controls inside a region do not survive a native rebuild.
export function toolActions(host: Component, width: number): Span[] {
  const shell = data(host, "shell"), frame = data(host, "rendered");
  if (!data(host, "compactable") || !data(host, "result") || data(host, "isPartial") || frame?.width !== width ||
      !shell || shell.kind === "self") return [];
  const spans: Span[] = [];
  const expanded = !data(host, "expanded");
  function add(slot: "call" | "result" | "fallback", region: Component, child: Component,
      x: number, y: number, w: number, height: number) {
    if (height > 0 && region instanceof MouseRegion && placement(region) === "native" &&
        data(region, "child") === child && typeof data(region, "onMouse") === "function" && passive(child))
      spans.push({x, y, width: w, height, action: {kind: "fold", slot, expanded}});
  }
  const fallback = shell.kind === "fallback";
  const index = frame.children.indexOf(fallback ? shell.region : shell.container);
  if (index < 0) return [];
  let y = 0;
  for (let i = 0; i < index; i++) y += frame.heights[i];
  if (fallback) {
    add("fallback", shell.region, shell.text, 0, y, width, frame.heights[index]);
  } else if (shell.kind === "default" && shell.container instanceof Box && placement(shell.container) === "native") {
    const box = data(shell.container, "rendered"), x = data(shell.container, "paddingX");
    y += data(shell.container, "paddingY");
    if (box?.width !== Math.max(1, width - 2 * x) || box.children.length > 2) return [];
    for (const [i, region] of box.children.entries()) {
      const child = shellChild(shell.container, i, region);
      if (child) add(i === 0 ? "call" : "result", region, child, x, y, box.width, box.heights[i]);
      y += box.heights[i];
    }
  }
  return spans;
}

function nativeSurface(capture: SurfaceCapture, host: Component, body: NativeToolBody, width: number): Surface {
  const shell = Reflect.get(host, "shell");
  if (!shell) return Reflect.get(host, "compacted") !== undefined ? restorable(host, () => undefined) : leaf(body);
  const self = shell.kind === "self";
  const height: number = Reflect.get(host, "selfRenderHeight");
  const children = body.inspect ?? (() => nativeChildren(host));
  const rows = capture.container(self ? shell.container : host, width, {shell: shell.container,
    ...(!self && {children})});
  const content = guard(event => {
    if (!self) return rows(event);
    if (event.y <= 0 || event.y > height) return;
    return rows({...event, y: event.y - 1, height});
  }, () => Reflect.get(host, "shell") === shell);
  return restorable(host, content);
}

export function inlineNativeToolBody(host: Component, body: NativeToolBody,
  shouldInline: () => boolean = () => true): NativeToolBody & { onCompact(): void } {
  let separator: Component | "compacted" | undefined = readSeparator(body.children[0]);
  let frame: BodyFrame | undefined;
  const matches = (children: readonly Component[]) => frame?.rawChildren.length === children.length &&
    frame.rawChildren.every((child, index) => child === children[index]);

  const inline: NativeToolBody & { onCompact(): void } = {
    onCompact() {
      // Pi-Bolt keeps the rendered lines but discards the shell that supplied the gap.
      if (frame) frame = {width: frame.width, top: frame.top, rawChildren: [], children: []};
      separator = "compacted";
    },
    get children() {
      const children = body.children;
      return frame && matches(children) ? frame.children : children;
    },
    render(width) {
      const native = body.render(width);
      const currentChildren = body.children, rawChildren = [...currentChildren];
      if (separator === "compacted" && rawChildren.length) separator = readSeparator(rawChildren[0]);
      const definition: unknown = Reflect.get(host, "toolDefinition");
      const self = typeof definition === "object" && definition !== null && Reflect.get(definition, "renderShell") === "self";
      const contentHeight: unknown = Reflect.get(host, "selfRenderHeight");
      const omitSeparator = shouldInline() && (separator === "compacted" || separator !== undefined && rawChildren[0] === separator);
      const top = omitSeparator && native[0] === "" &&
        (!self || (typeof contentHeight === "number" && contentHeight > 0)) ? 1 : 0;
      const lines = top ? native.slice(top) : native;
      const omitChild = top > 0 || (omitSeparator && self && contentHeight === 0);
      const children = lines.length === 0 ? [] : omitChild ? rawChildren.slice(1) : currentChildren;
      frame = {width, rawChildren, children, top};
      return lines;
    },
    handleMouse(event) {
      if (!frame || frame.width !== event.width || !matches(body.children)) return consumeMouse(event);
      return body.handleMouse?.({...event, y: event.y + frame.top, height: event.height + frame.top});
    },
    invalidate() { frame = undefined; body.invalidate(); },
  };
  bindSurface(body, (width, _height, capture) => nativeSurface(capture, host, body, width));
  bindSurface(inline, (width, _height, capture) => {
    const top = frame?.top ?? 0;
    const inner = nativeSurface(capture, host, body, width);
    return event => inner({...event, y: event.y + top, height: event.height + top});
  });
  return inline;
}
