import { Box, Container, MouseRegion, TruncatedText, stripTerminalSequences, visibleWidth,
  type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { BlockBoundary, isNativeBlockSpacer, type BlockSpacing } from "../block-boundary.ts";
import { captionText, paintCaption } from "../caption-text.ts";
import { bindSurface, guard, leaf, type Handler, type Surface } from "../transcript/pointer/target.ts";
import { isRecord } from "../intent.ts";
import type { NoticeHeading } from "./source.ts";
import { fitNoticeTitle, type PaintNoticeTitle } from "./title.ts";

interface NativeNoticeBody extends Component {
  readonly customComponent?: unknown;
  readonly _expanded: boolean;
  readonly outputPad?: number;
  setExpanded(expanded: boolean): void;
  setOutputPad?(padding: number): void;
}

interface RendererCaption {
  readonly region: MouseRegion;
  readonly line: TruncatedText;
  readonly text: string;
  readonly paddingX: number;
  readonly paddingY: number;
}

interface NoticeCard {
  readonly caption?: RendererCaption;
  readonly body: Component;
}

function outputCard(body: Component | undefined): NoticeCard | undefined {
  if (!(body instanceof MouseRegion)) return undefined;
  const box: unknown = Object.getOwnPropertyDescriptor(body, "child")?.value;
  if (!(box instanceof Box)) return undefined;
  const paddingY: unknown = Object.getOwnPropertyDescriptor(box, "paddingY")?.value;
  if (typeof paddingY !== "number" || !Number.isSafeInteger(paddingY) || paddingY < 1) return undefined;

  try {
    const children: unknown = box.children;
    if (!Array.isArray(children) || children.length === 0) return undefined;

    // Reuse only the renderer's own passive one-line component, not rendered terminal rows.
    const [line] = children as unknown[];
    const paddingX: unknown = Object.getOwnPropertyDescriptor(box, "paddingX")?.value;
    if (children.length !== 1 || !(line instanceof TruncatedText) || line.render !== TruncatedText.prototype.render ||
        Object.getOwnPropertyDescriptor(line, "paddingY")?.value !== 0 || Reflect.has(line, "handleMouse") ||
        body.render !== MouseRegion.prototype.render || body.handleMouse !== MouseRegion.prototype.handleMouse ||
        box.render !== Box.prototype.render || box.handleMouse !== Box.prototype.handleMouse ||
        typeof paddingX !== "number" || !Number.isSafeInteger(paddingX) || paddingX < 0) return { body };

    const text: unknown = Object.getOwnPropertyDescriptor(line, "text")?.value;
    if (typeof text !== "string" || !stripTerminalSequences(text.split("\n", 1)[0]!).trim()) return { body };
    return { body, caption: { region: body, line, text, paddingX, paddingY } };
  } catch {
    return undefined;
  }
}

function isNativeNotice(native: Component): native is NativeNoticeBody {
  return isRecord(native) && typeof native._expanded === "boolean" && typeof native.setExpanded === "function" &&
    (native.outputPad === undefined || typeof native.outputPad === "number") &&
    (native.setOutputPad === undefined || typeof native.setOutputPad === "function");
}

const containerRender = Container.prototype.render;
const containerMouse = Container.prototype.handleMouse;

function separateNoticeBody(native: NativeNoticeBody): Component | undefined {
  if (!(native instanceof Container) || native.render !== containerRender || native.handleMouse !== containerMouse) return undefined;

  const children = native.children;
  const [outer, body] = children;
  return children.length === 2 && isNativeBlockSpacer(outer) && body === native.customComponent ? body : undefined;
}

function titleLine({title, status}: NoticeHeading, open: boolean, width: number, paint: PaintNoticeTitle): string {
  const prefix = open ? "▾ " : "▸ ";
  if (!status) return fitNoticeTitle({prefix, title}, width, paint);
  const suffix = " — " + status;
  const titleWidth = width - visibleWidth(suffix);
  return titleWidth >= 4
    ? fitNoticeTitle({prefix, title}, titleWidth, paint) + suffix
    : fitNoticeTitle({prefix: prefix + status + " · ", title}, width, paint);
}

interface NoticeHost {
  isMounted(view: OrdinaryNoticeView): boolean;
  fullscreen(): object | undefined;
  blockSpacing(): BlockSpacing;
  outputPad(): number | undefined;
  requestRender(): void;
  paintTitle: PaintNoticeTitle;
}

export class OrdinaryNoticeView extends Container {
  private nativeOnly = false;
  private foldedText: string | undefined;
  private caption: RendererCaption | undefined;
  private closeHeading: NoticeHeading | undefined;
  private showHeader = false;
  private actionEpoch = 0;
  private transition: {superseded: boolean} | undefined;
  private displayedHeader: (() => Surface) | undefined;
  private readonly header: MouseRegion;
  private readonly boundary: BlockBoundary;

  static forNative(native: Component, heading: NoticeHeading | undefined, host: NoticeHost): OrdinaryNoticeView | undefined {
    if (!isNativeNotice(native)) return undefined;

    const body = separateNoticeBody(native), card = outputCard(body);
    if (!card || (!heading && !card.caption && !native._expanded)) return undefined;
    return new OrdinaryNoticeView(native, heading, host, card.body);
  }

  private constructor(private readonly native: NativeNoticeBody, private readonly heading: NoticeHeading | undefined,
    private readonly host: NoticeHost, body: Component) {
    super();
    this.boundary = new BlockBoundary(() => host.blockSpacing());
    this.header = new MouseRegion({
      render: width => this.renderHeader(width),
      invalidate() {},
    }, event => this.activateHeader(event));
    bindSurface(this.header, () => this.displayedHeader?.() ?? (() => undefined));
    bindSurface(this, (width, _height, capture) => {
      const epoch = this.actionEpoch;
      return capture.container(this, width, {capture: (child, _, height) =>
        child === this.header ? undefined : guard(capture.component(child, width, height),
          () => epoch === this.actionEpoch && this.host.isMounted(this))});
    });
    this.rebuild(body);
  }

  private headerActions(caption: RendererCaption | undefined, expanded: boolean, epoch: number): Surface {
    const desired = !!caption || !expanded;
    const visible = () => epoch === this.actionEpoch && this.showHeader && this.host.isMounted(this) &&
      this.caption?.region === caption?.region;
    const fold = guard(leaf(this.header, event => {
      if (event.type !== "click" || event.button !== "left") return;
      this.applyFold(desired, "header", caption);
      this.host.requestRender();
      return {handled: true};
    }, [this.header, epoch, caption?.region]), visible);
    if (!caption || this.heading) return fold;

    // The compact line is passive. Give the renderer its own callback, not
    // a second descent into a possibly different card.
    const {region, paddingY} = caption;
    const callback = Reflect.get(region, "onMouse") as Handler;
    const delegate = guard(leaf(region, callback, [region, callback, epoch]), () =>
      visible() && this.native.customComponent === region && Reflect.get(region, "onMouse") === callback &&
      outputCard(region)?.caption?.line === caption.line);
    return event => ({roles: [...(delegate({...event, y: paddingY, height: 2 * paddingY + 1})?.roles ?? []),
      ...(fold(event)?.roles ?? [])]});
  }

  private renderHeader(width: number): readonly string[] {
    const caption = this.caption, heading = this.heading ?? this.closeHeading;
    const expanded = this.native._expanded, epoch = this.actionEpoch;
    this.displayedHeader = () => this.headerActions(caption, expanded, epoch);
    if (heading) return paintCaption(width, this.host.outputPad(),
      columns => [titleLine(heading, !caption && this.native._expanded, columns, this.host.paintTitle)]);
    return caption && width > 0 ? paintCaption(width, caption.paddingX, columns => caption.line.render(columns)) : [];
  }

  private activateHeader(event: TuiMouseEvent) {
    if (this.transition || !this.showHeader || !this.host.isMounted(this)) return undefined;
    const caption = this.caption;
    if (caption && (!this.heading || !this.host.fullscreen())) {
      const result = caption.region.handleMouse({ ...event, y: caption.paddingY, height: 2 * caption.paddingY + 1 });
      if (result !== undefined) {
        if (result.handled) this.host.requestRender();
        return result;
      }
    }
    if (event.type !== "click" || event.button !== "left") return undefined;
    this.applyFold(caption ? true : !this.native._expanded, "header", caption);
    this.host.requestRender();
    return { handled: true };
  }

  setExpanded(value: boolean): void {
    this.applyFold(value, "bulk");
  }

  private applyFold(value: boolean, origin: "bulk" | "header", caption?: RendererCaption): void {
    const screen = this.host.fullscreen();
    if (screen && !this.host.isMounted(this)) return;
    const currentCaption = () => outputCard(separateNoticeBody(this.native))?.caption;
    const changed = this.native._expanded !== value;
    const fullscreenHeader = screen !== undefined && origin === "header";
    const reopen = fullscreenHeader && value && !changed && caption !== undefined;
    if (fullscreenHeader) {
      // A declining delegate may already have exposed the body in the same region.
      const before = currentCaption();
      if (caption && (before?.region !== caption.region || before.text !== caption.text)) return;
      if (!value && before && before.text === this.foldedText) return;
      if (!changed && !reopen) return;
    }

    // Even a bulk command that Pi ignores supersedes an in-flight reopen.
    const parent = this.transition;
    if (parent) parent.superseded = true;
    if (!changed && !reopen) {
      this.native.setExpanded(value);
      if (!parent) this.rebuild();
      return;
    }

    // The last visible line can be a body the renderer opened locally, not the folded reference.
    const foldedText = screen ? this.foldedText : value ? currentCaption()?.text : undefined;
    const hadCard = this.native.customComponent !== undefined;
    const command = {superseded: false};
    this.transition = command;
    const current = (requested: boolean) => !command.superseded && this.native._expanded === requested &&
      this.host.fullscreen() === screen && this.host.isMounted(this);
    this.actionEpoch++;
    this.closeHeading = undefined;
    try {
      // Pi ignores a repeated true. Keep the original caption across this private close.
      if (reopen) {
        this.native.setExpanded(false);
        if (!current(false)) return;
      }
      this.native.setExpanded(value);
      if (!value || !hadCard || !current(true)) return;

      const missing = this.native.customComponent === undefined;
      if (missing || (foldedText !== undefined && currentCaption()?.text === foldedText)) {
        // Pi-Bolt can keep an immediately supplied folded card without another build.
        if (missing || !screen) {
          this.native.setExpanded(false);
          if (!current(false)) return;
        }
        this.nativeOnly = true;
      } else if (origin === "header") {
        this.closeHeading = this.heading ?? (caption && {title: captionText(caption.text.split("\n", 1)[0]!).trim()});
      }
    } finally {
      this.transition = parent;
      if (!parent) this.rebuild(separateNoticeBody(this.native), !this.native._expanded);
    }
  }

  setOutputPad(padding: number): void {
    this.native.setOutputPad?.(padding);
    this.rebuild();
  }

  override invalidate(): void {
    this.native.invalidate();
    this.rebuild();
  }

  override render(width: number): readonly string[] {
    if (this.transition) return [];
    const padding = this.host.outputPad();
    // Some Pi hosts only forward the setting to specific native classes during a stream.
    if (typeof padding === "number" && typeof this.native.outputPad === "number" && padding !== this.native.outputPad &&
        this.native.setOutputPad && this.host.isMounted(this)) this.setOutputPad(padding);
    else this.rebuild();
    return super.render(width);
  }

  private rebuild(body = separateNoticeBody(this.native), foldedByHost = false): void {
    if (this.transition) return;
    const card = outputCard(body);
    const openedHere = body !== undefined && this.closeHeading !== undefined && this.native._expanded;
    // A body opened by this header does not need the folded card's shape.
    if (!card && !openedHere) this.nativeOnly = true;
    const supplied = this.nativeOnly ? undefined : card?.caption;
    if (supplied && (foldedByHost || (this.foldedText === undefined && !this.native._expanded)))
      this.foldedText = supplied.text;
    // A renderer can open a different one-line body or fold itself while Pi still requests expansion.
    this.caption = supplied?.text === this.foldedText ? supplied : undefined;
    if (!openedHere || this.nativeOnly || this.caption) this.closeHeading = undefined;
    const sourceHeader = !this.nativeOnly && !supplied && this.foldedText === undefined && this.heading !== undefined;
    this.showHeader = this.caption !== undefined || sourceHeader || this.closeHeading !== undefined;
    if (!this.showHeader) this.displayedHeader = undefined;

    const rows: Component[] = this.showHeader ? [this.header] : [];
    if (!this.caption && (!sourceHeader || this.native._expanded)) rows.push(body ?? this.native);
    const presentation = body ? this.boundary.before("start", rows) : rows;
    if (presentation.length === this.children.length && presentation.every((row, i) => this.children[i] === row)) return;

    this.clear();
    for (const row of presentation) this.addChild(row);
  }
}
