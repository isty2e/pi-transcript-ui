import { Container, Markdown, MouseRegion, Text, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { isNativeBlockSpacer } from "./block-boundary.ts";
import { boltMessageRendering, messageChildren, type BoltLiveLines } from "./bolt-message-render.ts";
import { isRecord } from "./intent.ts";
import { leadingShellZones } from "./message-appearance.ts";

const containerRender = Container.prototype.render;
const regionRender = MouseRegion.prototype.render;
const textRender = Text.prototype.render;
interface AssistantSpacing {
  readonly leading: number;
  readonly beforeThinking: readonly number[];
}
const NONE: AssistantSpacing = {leading: 0, beforeThinking: []};

// Read Pi's painted child geometry without rendering its content a second time.
function readBlocks(content: Container, width: number): { child: unknown; height: unknown }[] | undefined {
  const snapshot: unknown = Reflect.get(content, boltMessageRendering ? "rendered" : "childLines");
  if (isRecord(snapshot) && snapshot.width === width && Array.isArray(snapshot.children)) {
    const heights = boltMessageRendering ? snapshot.heights
      : Array.isArray(snapshot.parts) ? snapshot.parts.map(part => Array.isArray(part) ? part.length : undefined) : undefined;
    if (Array.isArray(heights) && snapshot.children.length === heights.length)
      return snapshot.children.map((child, i) => ({ child, height: heights[i] }));
  }
  if (boltMessageRendering) return undefined;

  const legacy: unknown = Reflect.get(content, "mouseLayout");
  if (isRecord(legacy) && legacy.width === width && Array.isArray(legacy.children) && legacy.children.every(isRecord))
    return legacy.children.map(entry => ({ child: entry.component, height: entry.height }));
  return undefined;
}

export function isThinking(child: Component): boolean {
  if (Reflect.getPrototypeOf(child) !== MouseRegion.prototype || child.render !== regionRender) return false;
  const inner: unknown = Reflect.get(child, "child");
  if (!(inner instanceof Markdown) && !(inner instanceof Text)) return false;
  const prototype = Reflect.getPrototypeOf(inner);
  return prototype === Markdown.prototype || (prototype === Text.prototype && inner.render === textRender);
}

interface AssistantBlock {
  readonly role: "prose" | "thinking" | "spacer" | "other";
  readonly slot: number;
  readonly start: number;
  readonly height: number;
  readonly separated: boolean;
  readonly control: boolean;
}

export interface ReplyLayout {
  readonly blocks: readonly AssistantBlock[];
  readonly leadingBlank: boolean;
}

// Reading contentContainer on a compacted Pi-Bolt reply would restore it.
export function assistantContent(component: Container): Container | undefined {
  const content: unknown = Reflect.get(component, boltMessageRendering ? "content" : "contentContainer");
  if (!(content instanceof Container) || Reflect.getPrototypeOf(content) !== Container.prototype ||
      content.render !== containerRender) return;
  const nested = messageChildren(component);
  return nested.length === 1 && nested[0] === content ? content : undefined;
}

export function observeReplyLayout(component: Container, width: number, lines: readonly string[],
    hasControl?: (child: Component) => boolean): ReplyLayout | undefined {
  const content = assistantContent(component);
  if (!content) return;
  const rendered = readBlocks(content, width), children = messageChildren(content);
  if (!rendered || rendered.length !== children.length) return;

  const blocks: AssistantBlock[] = [];
  let start = 0;
  for (const [slot, block] of rendered.entries()) {
    const child = children[slot], {height} = block;
    if (!child || block.child !== child || typeof height !== "number" || !Number.isSafeInteger(height) ||
        height < 0 || start + height > lines.length) return;
    const role = isNativeBlockSpacer(child) ? "spacer" : Reflect.getPrototypeOf(child) === Markdown.prototype ? "prose"
      : isThinking(child) ? "thinking" : "other";
    const separated = role === "thinking" && height > 0 && start > 0 &&
      (!stripTerminalSequences(lines[start - 1]!).trim() || !stripTerminalSequences(lines[start]!).trim());
    let control = false;
    if (role === "thinking" && hasControl) {
      try { control = hasControl(child); } catch { /* Absent controls do not erase geometry. */ }
    }
    blocks.push({role, slot, start, height, separated, control});
    start += height;
  }
  if (start === lines.length) return {blocks, leadingBlank: lines.length > 1 && lines[0] === leadingShellZones(lines[0]!)};
}

export function assistantSpacing(layout: ReplyLayout | undefined): AssistantSpacing {
  if (!layout) return NONE;
  const first = layout.blocks[0];
  const leading = layout.leadingBlank && first?.role === "spacer" && first.height === 1 ? 1 : 0;
  const beforeThinking: number[] = [];
  let precededByProse = false;
  for (const block of layout.blocks) {
    if (!block.height) continue;
    if (precededByProse && block.role === "thinking" && !block.separated) beforeThinking.push(block.start);
    precededByProse = block.role === "prose";
  }
  return {leading, beforeThinking};
}

export function spaceThinking(lines: readonly string[], gaps: readonly number[]): string[] | undefined {
  if (!gaps.length) return undefined;

  const spaced: string[] = [];
  let gap = 0;
  for (const [row, line] of lines.entries()) {
    if (row === gaps[gap]) { spaced.push(""); gap++; }
    spaced.push(line);
  }
  return spaced;
}

interface ObservedReplyLayout {
  readonly width: number;
  readonly revision: number;
  readonly spacing: AssistantSpacing;
  readonly empty: boolean | undefined;
}

function compactedFrame(component: Component): { width: number; live: BoltLiveLines } | undefined {
  if (!boltMessageRendering?.isCompacted.call(component)) return undefined;
  const frame: unknown = Reflect.get(component, "compacted");
  if (isRecord(frame) && typeof frame.width === "number" && frame.live instanceof boltMessageRendering.Lines)
    return { width: frame.width, live: frame.live };
  return undefined;
}

/** Derived layout survives Pi-Bolt compaction without entering Pi's native frame cache. */
export class BoltReplyLayouts {
  private readonly frames = new WeakMap<BoltLiveLines, ObservedReplyLayout>();

  observed(width: number, live: BoltLiveLines) {
    const known = this.frames.get(live);
    return known?.width === width && known.revision === live.revision ? known : undefined;
  }

  fromLive(component: Container, width: number, live: BoltLiveLines, layout: ReplyLayout | undefined): AssistantSpacing {
    if (boltMessageRendering?.isCompacted.call(component)) return this.observed(width, live)?.spacing ?? NONE;
    const spacing = assistantSpacing(layout);
    this.frames.set(live, { width, revision: live.revision, spacing, empty: layout && layout.blocks.length === 0 });
    return spacing;
  }

  followCopy(original: Component, copy: Component): void {
    const source = compactedFrame(original), target = compactedFrame(copy);
    if (!source || !target || source.width !== target.width || source.live.lines.length !== target.live.lines.length ||
        !source.live.lines.every((line, i) => line === target.live.lines[i])) return;

    const known = this.observed(source.width, source.live);
    if (known) this.frames.set(target.live, { ...known, revision: target.live.revision });
  }
}
