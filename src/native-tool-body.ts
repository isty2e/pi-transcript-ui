import type { Component } from "@earendil-works/pi-tui";
import { isNativeBlockSpacer } from "./block-boundary.ts";

export type NativeToolBody = Component & { readonly children: Component[] };

interface BodyFrame {
  readonly width: number;
  readonly rawChildren: readonly Component[];
  readonly children: Component[];
  readonly top: number;
}

function readSeparator(first: Component | undefined): Component | undefined {
  return isNativeBlockSpacer(first) ? first : undefined;
}

export function inlineNativeToolBody(host: Component, body: NativeToolBody,
  shouldInline: () => boolean = () => true): NativeToolBody & { onCompact(): void } {
  let separator: Component | "compacted" | undefined = readSeparator(body.children[0]);
  let frame: BodyFrame | undefined;
  const matches = (children: readonly Component[]) => frame?.rawChildren.length === children.length &&
    frame.rawChildren.every((child, index) => child === children[index]);

  return {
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
      if (!frame || frame.width !== event.width || !matches(body.children)) return {handled: true};
      return body.handleMouse?.({...event, y: event.y + frame.top, height: event.height + frame.top});
    },
    invalidate() { frame = undefined; body.invalidate(); },
  };
}
