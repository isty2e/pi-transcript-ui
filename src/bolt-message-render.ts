import * as Pi from "@earendil-works/pi-coding-agent";
import * as Tui from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";

export interface BoltLiveLines {
  readonly lines: readonly string[];
  readonly revision: number;
  changedSince(revision: number): number;
}

type LivePaint = (this: Component, width: number) => BoltLiveLines | undefined;

function readBoltMessageRendering() {
  const assistant = Pi.AssistantMessageComponent?.prototype;
  if (!assistant) return undefined;

  const markLive: unknown = Reflect.get(Tui, "markLiveRender");
  const markReports: unknown = Reflect.get(Tui, "markReportsChanges");
  const notify: unknown = Reflect.get(Tui, "reportRenderChange");
  const lines: unknown = Reflect.get(Tui, "LiveLineArray");
  const renderLive: unknown = Reflect.get(assistant, "renderLive");
  const isCompacted: unknown = Reflect.get(assistant, "isCompacted");
  const compactedCopy: unknown = Reflect.get(assistant, "compactedCopy");
  if (typeof markLive !== "function" || typeof notify !== "function" || typeof lines !== "function" ||
      typeof renderLive !== "function" || typeof isCompacted !== "function" || typeof compactedCopy !== "function")
    return undefined;

  return {
    markLive: markLive as (paint: Component["render"], live: LivePaint) => void,
    markReports: typeof markReports === "function" ? markReports as
      (type: { prototype: Pick<Component, "render"> }) => void : undefined,
    notify: notify as (component: Component) => void,
    Lines: lines as new () => BoltLiveLines & { lines: string[] },
    renderLive: renderLive as (this: Component, width: number) => BoltLiveLines,
    isCompacted: isCompacted as (this: Component) => boolean,
    compactedCopy: compactedCopy as (this: Component) => Component,
  };
}

// These optional SDK hooks are not present in stock Pi.
export const boltMessageRendering = readBoltMessageRendering();
