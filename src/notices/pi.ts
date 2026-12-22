import { Box, Container, MouseRegion, TruncatedText, stripTerminalSequences, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { BlockBoundary, isNativeBlockSpacer, type BlockSpacing } from "../block-boundary.ts";
import { captionText } from "../caption-text.ts";
import { bindSurface, guard, leaf, type Handler, type Surface } from "../transcript/pointer/target.ts";
import { isRecord } from "../intent.ts";
import type { NoticeHeading } from "./source.ts";
import { noticeHeader, renderNoticeHeader, type Notice, type NoticeHeader, type PaintEntryTitle } from "./title.ts";

interface NativeNoticeBody extends Component {
  readonly customComponent?: unknown;
  readonly _expanded: boolean;
  readonly outputPad?: number;
  setExpanded(expanded: boolean): void;
  setOutputPad?(padding: number): void;
}

interface Caption {
  readonly region: MouseRegion;
  readonly line: TruncatedText;
  readonly callback: Handler;
  readonly paddingX: number;
  readonly paddingY: number;
}

interface Card {
  readonly face: Component;
  readonly caption?: Caption;
  readonly title?: string;
}

function outputCard(body: Component | undefined): Card | undefined {
  if (!(body instanceof MouseRegion)) return;
  const box: unknown = Object.getOwnPropertyDescriptor(body, "child")?.value;
  if (!(box instanceof Box)) return;
  const paddingY: unknown = Object.getOwnPropertyDescriptor(box, "paddingY")?.value;
  const paddingX: unknown = Object.getOwnPropertyDescriptor(box, "paddingX")?.value;
  const callback = Object.getOwnPropertyDescriptor(body, "onMouse")?.value;
  if (typeof paddingY !== "number" || !Number.isSafeInteger(paddingY) || paddingY < 1 ||
      typeof paddingX !== "number" || !Number.isSafeInteger(paddingX) || paddingX < 0 ||
      typeof callback !== "function" || body.render !== MouseRegion.prototype.render ||
      body.handleMouse !== MouseRegion.prototype.handleMouse || box.render !== Box.prototype.render ||
      box.handleMouse !== Box.prototype.handleMouse) return;
  const children = box.children;
  if (!Array.isArray(children) || !children.length) return;
  const [line] = children;
  if (children.length !== 1 || !(line instanceof TruncatedText)) return {face: line!};
  if (line.render !== TruncatedText.prototype.render || Object.getOwnPropertyDescriptor(line, "paddingY")?.value !== 0 ||
      Reflect.has(line, "handleMouse")) return;
  const inset: unknown = Object.getOwnPropertyDescriptor(line, "paddingX")?.value;
  if (typeof inset !== "number" || !Number.isSafeInteger(inset) || inset < 0) return;
  const text: unknown = Object.getOwnPropertyDescriptor(line, "text")?.value;
  if (typeof text !== "string") return;
  const title = text.split("\n", 1)[0]!;
  if (!stripTerminalSequences(title).trim()) return;
  return {face: line, caption: {region: body, line, callback, paddingX: paddingX + inset, paddingY}, title};
}

function isNativeNotice(native: Component): native is NativeNoticeBody {
  return isRecord(native) && typeof native._expanded === "boolean" && typeof native.setExpanded === "function" &&
    (native.outputPad === undefined || typeof native.outputPad === "number") &&
    (native.setOutputPad === undefined || typeof native.setOutputPad === "function");
}

// Ask the mounted Pi implementation for its own key helpers and theme. Only
// collect arguments here: Pi catches renderer errors and builds an error box.
export function expandedEntryArguments(original: Component, entry: object, renderer: unknown): unknown[] | undefined {
  const matches = (host: unknown, render: unknown): host is NativeNoticeBody =>
    host instanceof Container && isNativeNotice(host) && typeof Reflect.get(host, "hasContent") === "function" &&
    Reflect.get(host, "entry") === entry && Reflect.get(host, "renderer") === render;
  if (!matches(original, renderer)) return;
  const prototype = Reflect.getPrototypeOf(original);
  const Host: unknown = prototype && Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  if (typeof Host !== "function" || Host.prototype !== prototype || original.constructor !== Host) return;

  const calls: unknown[][] = [];
  const observe = (...args: unknown[]) => {
    if (args[0] === entry && isRecord(args[1]) && args[1].expanded === true) calls.push(args);
  };
  const sample: unknown = Reflect.construct(Host, [entry, observe, original.outputPad]);
  if (sample === original || !matches(sample, observe) || Reflect.getPrototypeOf(sample) !== prototype) return;
  sample.setExpanded(true);
  return calls.length === 1 ? calls[0] : undefined;
}

const containerRender = Container.prototype.render;
const containerMouse = Container.prototype.handleMouse;

function separateNoticeBody(native: NativeNoticeBody): Component | undefined {
  if (!(native instanceof Container) || native.render !== containerRender || native.handleMouse !== containerMouse) return;
  const children = native.children;
  const [outer, body] = children;
  return children.length === 2 && isNativeBlockSpacer(outer) && body === native.customComponent ? body : undefined;
}

interface NoticeHost {
  isMounted(view: OrdinaryNoticeView): boolean;
  observeHeading(): NoticeHeading | undefined | null;
  fullscreen(): object | undefined;
  blockSpacing(): BlockSpacing;
  outputPad(): number | undefined;
  measuring(): boolean;
  requestRender(): void;
  paintTitle: PaintEntryTitle;
}

type Frame<Binding> = {readonly binding: Binding; readonly header: NoticeHeader; readonly lines: readonly string[]};

/** Only a displayed layout can replace the header's action or Pi's child hit map. */
export abstract class NoticeView<Binding> extends Container {
  protected readonly header: MouseRegion;
  protected displayed: Frame<Binding> | undefined;
  private readonly boundary: BlockBoundary;

  constructor(spacing: () => BlockSpacing, private readonly paintTitle: PaintEntryTitle) {
    super();
    this.boundary = new BlockBoundary(spacing);
    this.header = new MouseRegion({render: () => this.displayed?.lines ?? [], invalidate() {}}, event => this.activateHeader(event));
    bindSurface(this.header, () => this.displayed ? this.headerActions(this.displayed) : () => undefined);
  }

  protected abstract foldCommand(display: Frame<Binding>): ((desired: boolean) => void) | undefined;

  private resolveFold(display: Frame<Binding>): Handler | undefined {
    const apply = this.foldCommand(display);
    if (!apply) return;
    return event => {
      if (event.type !== "click" || event.button !== "left") return;
      apply(!display.header.open);
      return {handled: true};
    };
  }

  protected headerActions(display: Frame<Binding>, path: readonly (object | number | undefined)[] = [this.header]): Surface {
    return local => ({roles: [{component: this.header, local, path, valid: () => true,
      resolve: () => this.resolveFold(display)}]});
  }

  protected activateHeader(event: TuiMouseEvent, display = this.displayed) {
    if (display) return this.resolveFold(display)?.(event);
  }

  protected presentNotice(notice: Notice, width: number, padding: number | undefined,
    body: readonly Component[], binding: Binding, measuring: boolean, separate = true): readonly string[] | undefined {
    const header = noticeHeader(notice);
    const display = header && {binding, header, lines: renderNoticeHeader(header, width, padding, this.paintTitle)};
    const rows: Component[] = [];
    if (display) rows.push(measuring ? {render: () => display.lines, invalidate() {}} : this.header);
    if (!header || header.open) rows.push(...body);
    const layout = separate ? this.boundary.before("start", rows) : rows;
    if (measuring) {
      const probe = new Container();
      for (const row of layout) probe.addChild(row);
      return probe.render(width);
    }
    this.displayed = display;
    if (layout.length === this.children.length && layout.every((row, i) => this.children[i] === row)) return;
    this.clear();
    for (const row of layout) this.addChild(row);
  }
}

interface NoticeBinding {
  readonly body: Component | undefined;
  readonly caption: Caption | undefined;
  readonly epoch: number;
}

type Displayed = Frame<NoticeBinding>;

interface Observation {
  readonly notice: Notice;
  readonly body: Component | undefined;
  readonly caption: Caption | undefined;
}

// A passive TruncatedText is the supported folded face. A body may also be one
// line long. Neither the text nor a renderer's response establishes its role.
export function ordinaryNotice(requested: boolean, mounted: Notice["mounted"], heading: NoticeHeading | undefined,
    line: string | undefined, close: string | undefined, paired: boolean): Notice {
  if (mounted === "folded" && line && !heading)
    return {role: "notice", requested, mounted, heading: {title: line}, control: "caption"};
  const title = heading ?? (close && mounted === "body" ? {title: close} : undefined);
  const button = mounted === "folded" || mounted === "body" && paired;
  return {role: "notice", requested, mounted, heading: title, control: button && title ? "button" : undefined};
}

export function individualCommand(notice: Notice, desired: boolean, fullscreen: boolean) {
  if (notice.mounted !== (desired ? "folded" : "body")) return;
  if (notice.requested !== desired) return "assign";
  if (desired && fullscreen) return "reopen";
}

export class OrdinaryNoticeView extends NoticeView<NoticeBinding> {
  private epoch = 0;
  private transition: {superseded: boolean} | undefined;
  // An explicit native build can establish a face even without a reusable
  // caption. Its evidence expires with that exact mounted content.
  private assigned: {face: Component; mounted: "folded" | "body" | "unknown"; label?: string} | undefined;

  static forNative(native: Component, host: NoticeHost): OrdinaryNoticeView | undefined {
    if (!isNativeNotice(native)) return;
    const card = outputCard(separateNoticeBody(native));
    if (!card || !card.caption && !native._expanded && !host.observeHeading()) return;
    return new OrdinaryNoticeView(native, host, card);
  }

  private constructor(private readonly native: NativeNoticeBody, private readonly host: NoticeHost, card: Card) {
    super(host.blockSpacing, host.paintTitle);
    if (!card.caption) this.assigned = {face: card.face, mounted: native._expanded ? "body" : "folded"};
    bindSurface(this, (width, _height, capture) => {
      const epoch = this.epoch;
      return capture.container(this, width, {capture: (child, _, height) =>
        child === this.header ? undefined : guard(capture.component(child, width, height), () =>
          epoch === this.epoch && this.host.isMounted(this) && (this.observe().body ?? this.native) === child)});
    });
  }

  private observe(): Observation {
    const requested = this.native._expanded;
    const body = separateNoticeBody(this.native);
    const card = outputCard(body);
    let heading: NoticeHeading | undefined | null;
    try { heading = this.host.observeHeading(); }
    catch { heading = null; }
    const assigned = this.assigned?.face === (card?.face ?? body) ? this.assigned : undefined;
    let mounted: Notice["mounted"] = this.native.customComponent === undefined ? "missing" : "unknown";
    if (heading !== null && typeof requested === "boolean" && body && assigned?.mounted !== "unknown") {
      if (card?.caption) mounted = "folded";
      else if (assigned) mounted = assigned.mounted;
      else if (card) mounted = "body";
    }
    const notice = ordinaryNotice(requested, mounted, heading ?? undefined, card?.title, assigned?.label, !!assigned);
    return {notice, body, caption: card?.caption};
  }

  private recordBuild(mounted: "folded" | "body" | "unknown", label?: string): void {
    const body = separateNoticeBody(this.native);
    const card = outputCard(body);
    this.assigned = body && (mounted !== "folded" || card && !card.caption)
      ? {face: card?.face ?? body, mounted, ...(label && {label})} : undefined;
  }

  private current(display: Displayed): Observation | undefined {
    if (this.transition || this.epoch !== display.binding.epoch || !this.host.isMounted(this)) return;
    const now = this.observe(), header = noticeHeader(now.notice);
    if (now.body !== display.binding.body || !header || header.open !== display.header.open || header.control !== display.header.control) return;
    const prior = display.binding.caption;
    if (prior && (now.caption?.region !== prior.region || now.caption.line !== prior.line || now.caption.callback !== prior.callback)) return;
    return now;
  }

  protected override headerActions(display: Displayed): Surface {
    const {binding: {caption, epoch}, header} = display;
    const fold = super.headerActions(display, [this.header, display.binding.body, epoch]);
    if (!caption || header.control !== "caption") return fold;
    const {region, paddingY, callback} = caption;
    const delegate = guard(leaf(region, callback, [region, callback, epoch]), () => !!this.current(display));
    return event => ({roles: [...(delegate({...event, y: paddingY, height: 2 * paddingY + 1})?.roles ?? []),
      ...(fold(event)?.roles ?? [])]});
  }

  protected override activateHeader(event: TuiMouseEvent) {
    const display = this.displayed;
    if (!display) return;
    const {binding: {caption}, header} = display;
    if (caption && (header.control === "caption" || !this.host.fullscreen())) {
      if (!this.current(display)) return;
      const response = caption.callback.call(caption.region, {...event, y: caption.paddingY, height: 2 * caption.paddingY + 1});
      if (response?.handled || response?.capture || response?.focus) {
        this.host.requestRender();
        return response;
      }
    }
    return super.activateHeader(event, display);
  }

  protected foldCommand(display: Displayed) {
    const before = this.current(display);
    if (!before) return;
    return (desired: boolean) => {
      this.applyFold(desired, before, display);
      this.host.requestRender();
    };
  }

  setExpanded(value: boolean): void {
    if (this.host.isMounted(this)) this.applyFold(value, this.observe());
  }

  private applyFold(value: boolean, before: Observation, display?: Displayed): void {
    const screen = this.host.fullscreen();
    const effect = display ? individualCommand(before.notice, value, !!screen) : "assign";
    if (!effect) return;

    const parent = this.transition;
    if (parent) parent.superseded = true;
    const command = {superseded: false};
    this.transition = command;
    const current = () => !command.superseded && this.host.fullscreen() === screen && this.host.isMounted(this);
    const changed = before.notice.requested !== value || effect === "reopen";
    if (changed) {
      this.epoch++;
      this.assigned = undefined;
    }
    try {
      if (effect === "reopen") {
        this.native.setExpanded(false);
        if (!current() || this.observe().notice.requested) return;
      }
      this.native.setExpanded(value);
      if (!changed || !current()) return;
      const after = this.observe();
      if (after.notice.requested !== value) return;
      if (!value) this.recordBuild("folded");
      else if (before.body && (after.notice.mounted === "missing" || after.notice.mounted === "folded")) {
        if (after.notice.mounted === "missing" || !screen) this.native.setExpanded(false);
        if (current()) this.recordBuild("unknown");
      } else if (display || before.notice.control === "button" && !before.caption) {
        this.recordBuild("body", display?.header.control === "caption" ? captionText(display.header.title).trim() : undefined);
      }
    } finally {
      this.transition = parent;
    }
  }

  setOutputPad(padding: number): void {
    this.native.setOutputPad?.(padding);
    this.afterRefresh();
  }

  override invalidate(): void {
    this.native.invalidate();
    this.afterRefresh();
  }

  private afterRefresh(): void {
    if (this.assigned) this.recordBuild(this.assigned.mounted, this.assigned.label);
  }

  override render(width: number): readonly string[] {
    if (this.transition) return [];
    const measuring = this.host.measuring();
    const padding = this.host.outputPad();
    if (!measuring && typeof padding === "number" && typeof this.native.outputPad === "number" && padding !== this.native.outputPad &&
        this.native.setOutputPad && this.host.isMounted(this)) this.setOutputPad(padding);
    if (this.transition) return [];
    const {notice, caption, body} = this.observe();
    const inset = notice.control === "caption" ? caption?.paddingX : padding;
    return this.presentNotice(notice, width, inset, [body ?? this.native],
      {body, caption, epoch: this.epoch}, measuring, !!body) ?? super.render(width);
  }
}
