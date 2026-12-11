import { Container, Markdown, MouseRegion, Text, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { isNativeBlockSpacer } from "./block-boundary.js";
import { boltMessageRendering, type BoltLiveLines } from "./bolt-message-render.js";
import { isRecord } from "./intent.js";
import { leadingShellZones } from "./message-appearance.js";

const containerRender = Container.prototype.render;
const inspectChildren: unknown = Reflect.get(Container.prototype, "childComponents");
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

function isThinking(child: Component): boolean {
  if (Reflect.getPrototypeOf(child) !== MouseRegion.prototype || child.render !== regionRender) return false;
  const inner: unknown = Reflect.get(child, "child");
  if (!(inner instanceof Markdown) && !(inner instanceof Text)) return false;
  const prototype = Reflect.getPrototypeOf(inner);
  return prototype === Markdown.prototype || (prototype === Text.prototype && inner.render === textRender);
}

function replyChildren(component: Container): readonly Component[] {
  // On live Pi-Bolt containers, the mutable getter dirties the layout even on a read.
  return boltMessageRendering && typeof inspectChildren === "function" ?
    Reflect.apply(inspectChildren, component, []) as readonly Component[] : component.children;
}

export function assistantSpacing(component: Container, width: number, lines: readonly string[]): AssistantSpacing {
  if (lines.length < 2) return NONE;

  // Pi-Bolt's public contentContainer getter can restore a compacted reply.
  const content: unknown = Reflect.get(component, boltMessageRendering ? "content" : "contentContainer");
  if (!(content instanceof Container) || Reflect.getPrototypeOf(content) !== Container.prototype ||
      content.render !== containerRender)
    return NONE;
  const nested = replyChildren(component);
  if (nested.length !== 1 || nested[0] !== content) return NONE;

  const blocks = readBlocks(content, width);
  const children = replyChildren(content);
  if (!blocks || blocks.length !== children.length) return NONE;

  const first = children[0];
  const leading = isNativeBlockSpacer(first) &&
    blocks[0]?.height === 1 && lines[0] === leadingShellZones(lines[0]!) ? 1 : 0;
  const gaps: number[] = [];
  let row = 0, precededByProse = false;
  for (const [index, block] of blocks.entries()) {
    const child = children[index]!, { height } = block;
    if (block.child !== child || typeof height !== "number" || !Number.isSafeInteger(height) ||
        height < 0 || row + height > lines.length) return NONE;
    if (!height) continue;

    if (precededByProse && isThinking(child) &&
        stripTerminalSequences(lines[row - 1]!).trim() && stripTerminalSequences(lines[row]!).trim())
      gaps.push(row);

    precededByProse = Reflect.getPrototypeOf(child) === Markdown.prototype;
    row += height;
  }
  return row === lines.length ? {leading, beforeThinking: gaps} : NONE;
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

interface ObservedGaps {
  readonly width: number;
  readonly revision: number;
  readonly spacing: AssistantSpacing;
}

function compactedFrame(component: Component): { width: number; live: BoltLiveLines } | undefined {
  if (!boltMessageRendering?.isCompacted.call(component)) return undefined;
  const frame: unknown = Reflect.get(component, "compacted");
  if (isRecord(frame) && typeof frame.width === "number" && frame.live instanceof boltMessageRendering.Lines)
    return { width: frame.width, live: frame.live };
  return undefined;
}

/** Derived layout survives Pi-Bolt compaction without entering Pi's native frame cache. */
export class BoltAssistantSpacing {
  private readonly frames = new WeakMap<BoltLiveLines, ObservedGaps>();

  fromLive(component: Container, width: number, live: BoltLiveLines): AssistantSpacing {
    const known = this.frames.get(live);
    if (known?.width === width && known.revision === live.revision) return known.spacing;
    if (boltMessageRendering?.isCompacted.call(component)) return NONE;

    const spacing = assistantSpacing(component, width, live.lines);
    this.frames.set(live, { width, revision: live.revision, spacing });
    return spacing;
  }

  followCopy(original: Component, copy: Component): void {
    const source = compactedFrame(original), target = compactedFrame(copy);
    if (!source || !target || source.width !== target.width || source.live.lines.length !== target.live.lines.length) return;

    const known = this.frames.get(source.live);
    if (known?.width === source.width && known.revision === source.live.revision)
      this.frames.set(target.live, { ...known, revision: target.live.revision });
  }
}
