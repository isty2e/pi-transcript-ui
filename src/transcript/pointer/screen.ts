import { Container, type Component, type ScrollView, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { boltMessageRendering, type BoltLiveLines } from "../../bolt-message-render.ts";
import { NativeMethods, reportSafely, type CleanupOutcome } from "../hooks.ts";
import type { PassageLayout } from "../passage.ts";
import { gestures, supportsGestures, type MouseHost } from "./gesture.ts";
import { SurfaceCapture, type Surface } from "./target.ts";

interface Output {
  readonly live: BoltLiveLines;
  readonly lines: readonly string[];
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly hit: Surface;
}

interface Chat extends Component {
  readonly mountedRows: readonly Component[];
}

interface Delivery extends Output {
  readonly passage: Pick<PassageLayout, "paint" | "readable"> | undefined;
}

interface Source {
  active(): boolean;
  retiring?: boolean;
  collecting?: {capture: SurfaceCapture; deliveries: Delivery[]; snapshot(): Delivery["passage"]} | undefined;
}

const sources = new WeakMap<Component, Source>();
const observers = new WeakMap<Component, () => void>();
const drawing = new WeakMap<Renderer, {overlap: boolean; withdraw(): void}>();

function sample(live: BoltLiveLines, width: number, hit: Surface): Output {
  const {lines, revision} = live;
  return {live, lines, revision, width, height: lines.length, hit};
}

export function attachOutput(chat: Chat, active: Source["active"], measure: (width: number) => BoltLiveLines,
    sourceOf: (child: Component) => Component) {
  const source: Source = {active};
  sources.set(chat, source);
  return {
    render(width: number) {
      const collecting = source.collecting;
      if (!collecting) return;
      const live = measure(width);
      const hit = collecting.capture.container(chat, width, {children: () => chat.mountedRows,
        chat: owner => chat.mountedRows.some(slot => sourceOf(slot) === owner)});
      collecting.deliveries.push({...sample(live, width, hit), passage: collecting.snapshot()});
      return live;
    },
    retire<T>(run: () => T): T {
      if (sources.get(chat) !== source || source.retiring) return run();
      source.retiring = true;
      try {
        observers.get(chat)?.();
        return run();
      } finally {
        if (sources.get(chat) === source) sources.delete(chat);
      }
    },
    release() { if (!source.retiring && sources.get(chat) === source) sources.delete(chat); },
  };
}

interface Rect { x: number; y: number; width: number; height: number }
interface LayoutBox {
  component: Component;
  rect: Rect;
  clip: Rect;
  scrollView?: ScrollView;
  children: LayoutBox[];
  lines: readonly string[];
}

interface Renderer extends MouseHost {
  currentLayout?: { primaryScrollView: ScrollView; root: LayoutBox;
    renderCache: Map<Component, {width: number; lines: readonly string[]; others?: Map<number, readonly string[]>}> };
  stopped: boolean;
  altScreenActive: boolean;
  contentChanged: boolean;
  doRender(): void;
  requestRender(force?: boolean): void;
}

interface Candidate extends Output {
  readonly passage: PassageLayout | undefined;
  readonly source: Source;
}

function documentSlot(document: Container, chat: Component, live: BoltLiveLines) {
  const state = Reflect.get(document, "rendered");
  if (!state || state.live !== live) return;
  const {children, heights, offsets, width} = state;
  const index = children?.indexOf(chat) ?? -1;
  if (index < 0 || children.lastIndexOf(chat) !== index || !heights) return;
  let start = 0;
  for (let i = 0; i < index; i++) start += heights[i];
  if (offsets?.[index] !== start) return;
  return {width, start, height: heights[index],
    live: state.lives?.[index], revision: state.revisions?.[index], lines: state.arrays?.[index]};
}

function accept(capture: SurfaceCapture, document: Container, chat: Component, source: Source,
    deliveries: readonly Delivery[], live: BoltLiveLines): Candidate | undefined {
  const slot = documentSlot(document, chat, live);
  if (!slot) return;
  let selected: Delivery | undefined;
  for (const output of deliveries) {
    if (slot.width !== output.width || slot.height !== output.height || slot.live !== output.live ||
        slot.revision !== output.revision || slot.lines !== output.lines) continue;
    if (selected) return;
    selected = output;
  }
  if (!selected) return;
  const {width, hit: chatHit, passage} = selected;
  const hit = capture.container(document, width, {capture: child => child === chat ? chatHit : undefined});
  const output = sample(live, width, hit);
  return {...output, source, passage: passage && {...passage, start: slot.start, documentHeight: output.height}};
}

function primaryBox(box: LayoutBox, view: ScrollView): LayoutBox | undefined {
  if (box.scrollView === view) return box.children[0];
  for (const child of box.children) {
    const found = primaryBox(child, view);
    if (found) return found;
  }
  return undefined;
}

type DisplayedBox = Pick<LayoutBox, "rect" | "clip">;

function visible(event: TuiMouseEvent, box: DisplayedBox) {
  const {rect, clip} = box;
  const {screenX: x, screenY: y} = event;
  return x >= clip.x && x < clip.x + clip.width && y >= clip.y && y < clip.y + clip.height &&
    event.x === x - rect.x && event.y === y - rect.y && event.width === rect.width && event.height === rect.height;
}

interface Pass {
  readonly source: Source;
  pending?: {output: Candidate | undefined} | undefined;
  candidate?: Candidate | undefined;
  selected?: Candidate | undefined;
}

function intact(output: Output) {
  return output.live.lines === output.lines && output.live.revision === output.revision &&
    output.height === output.lines.length;
}

export function observePointer(renderer: object, view: ScrollView, document: Component, chat: Component,
  current: () => boolean, release: (outcome: CleanupOutcome) => void, report: (error: unknown) => void,
  snapshot: () => Delivery["passage"]) {
  const screen = renderer as Renderer;
  const compose = Reflect.get(document, "renderLiveChildren");
  if (!boltMessageRendering || !(document instanceof Container) || document.render !== Container.prototype.render ||
      document.handleMouse !== Container.prototype.handleMouse || !("mountedRows" in chat) ||
      typeof compose !== "function" || typeof screen.doRender !== "function" || !supportsGestures(screen) ||
      typeof screen.requestRender !== "function") return;
  const methods = new NativeMethods(screen, ["doRender"]);
  const input = new NativeMethods(document, ["handleMouse", "renderLiveChildren"]);
  const draw = screen.doRender, original = document.handleMouse;
  let work: Pass | undefined;
  let painted: {output: Candidate; box: DisplayedBox; layout: Renderer["currentLayout"]} | undefined;
  let repair: (() => void) | undefined;
  let retry = false, disturbed = false, disposed = false, lifetime = {};
  const mouse = gestures(screen, view, current, release, report);

  function reset() {
    lifetime = {};
    work = painted = repair = undefined;
    retry = disturbed = false;
    mouse.reset();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (observers.get(chat) === reset) observers.delete(chat);
    work = painted = repair = undefined;
    mouse.dispose();
    release(input.release());
    release(methods.release());
  }

  function produce(this: Container, width: number) {
    const pass = work;
    if (this !== document || !pass) {
      if (this === document) disturbed = true;
      return compose.call(this, width);
    }
    const {source} = pass, outer = source.collecting;
    repair?.();
    const capture = new SurfaceCapture(), deliveries: Delivery[] = [];
    source.collecting = {capture, deliveries, snapshot};
    try {
      const result = compose.call(this, width);
      if (work === pass) {
        pass.pending = {output: accept(capture, this, chat, source, deliveries, result)};
        repair = capture.checks.takeRepair();
      }
      return result;
    } finally { source.collecting = outer; }
  }

  function layout(rows: number) {
    const pass = work;
    if (!pass) return;
    // A search can lay out the same output twice. Only a fresh document
    // production supersedes the candidate, never a chat-only measurement.
    if (pass.pending) {
      pass.candidate = pass.pending.output;
      pass.pending = undefined;
    }
    pass.selected = pass.candidate?.height === rows ? pass.candidate : undefined;
    return pass.selected?.passage;
  }

  function withdraw() {
    work = painted = repair = undefined;
    disturbed = true;
    mouse.disarm();
  }

  function failedFrame() {
    withdraw();
    if (retry) {
      dispose();
      reportSafely(() => report(new Error("Cannot match Pi-Bolt's primary document to its transcript")));
    } else retry = true;
  }

  function render(this: Renderer) {
    if (this !== screen) return draw.call(this);
    // Two draws can finish in the opposite order from their terminal writes.
    // The outer call owns recovery even if the presentation changes inside it.
    const outer = drawing.get(screen);
    if (outer) {
      outer.overlap = true;
      outer.withdraw();
      if (outer.withdraw !== withdraw) withdraw();
      return draw.call(this);
    }
    const entry = {overlap: false, withdraw};
    drawing.set(screen, entry);
    const source = sources.get(chat), binding = lifetime;
    const running = () => !screen.stopped && screen.altScreenActive;
    const owns = () => !disposed && lifetime === binding && running() && current() &&
      source !== undefined && source === sources.get(chat) && !source.retiring && source.active();
    let matched = false;
    try {
      if (!source || !owns()) return draw.call(this);
      const before = screen.currentLayout, previous = painted?.output;
      const reusable = !disturbed && !screen.contentChanged && before === painted?.layout && previous?.source === source &&
        intact(previous) ? previous : undefined;
      if (!reusable && !screen.contentChanged) screen.requestRender();
      disturbed = false;
      const pass: Pass = {source, candidate: reusable};
      work = pass;
      draw.call(this);
      const next = screen.currentLayout;
      if (pass !== work || entry.overlap || !owns()) return;
      if (before === next && next && painted?.layout === next && previous && intact(previous)) {
        disturbed ||= !!pass.pending || !!pass.selected && pass.selected !== previous;
        matched = true;
        return;
      }
      const box = next?.primaryScrollView === view && primaryBox(next.root, view);
      const output = pass.selected;
      const saved = next?.renderCache.get(document);
      const selected = output && (saved?.width === output.width ? saved.lines : saved?.others?.get(output.width));
      if (!box || box.component !== document || !output || selected !== output.lines || box.lines !== output.lines ||
          box.rect.width !== output.width || box.rect.height !== output.height) return;
      painted = {output, box: {rect: {...box.rect}, clip: {...box.clip}}, layout: next};
      disturbed = !!pass.pending || !intact(output);
      mouse.publish(output === previous ? undefined :
        event => output.hit({...event, width: output.width, height: output.height}));
      if (!entry.overlap && owns()) retry = false;
      matched = true;
    } finally {
      drawing.delete(screen);
      work = undefined;
      const failed = (!matched || entry.overlap) && owns();
      if (failed) failedFrame();
      if ((failed || entry.overlap) && running()) {
        try { screen.requestRender(entry.overlap); }
        catch (error) { reportSafely(() => report(error)); }
      }
    }
  }

  function route(this: Container, event: TuiMouseEvent) {
    const source = sources.get(chat);
    if (this !== document || disposed || !current() || !source || !source.retiring && !source.active())
      return original.call(this, event);
    if (source.retiring) return;
    const frame = painted;
    if (frame?.output.source === source && screen.currentLayout === frame.layout && visible(event, frame.box))
      return mouse.route(event, frame.output.hit(event));
    return mouse.route(event);
  }

  try {
    methods.install("doRender", render);
    input.install("renderLiveChildren", produce);
    input.install("handleMouse", route);
    observers.set(chat, reset);
    return {layout, reset, dispose, displayed: () => painted?.output.passage};
  } catch (error) {
    dispose();
    throw error;
  }
}
