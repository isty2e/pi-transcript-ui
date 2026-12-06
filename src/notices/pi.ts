import { Box, Container, MouseRegion, TruncatedText, stripTerminalSequences, visibleWidth,
  type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { BlockBoundary, isNativeBlockSpacer, type BlockSpacing } from "../block-boundary.js";
import { captionText, paintCaption } from "../caption-text.js";
import { isRecord } from "../intent.js";
import type { NoticeHeading } from "./source.js";
import { fitNoticeTitle, type PaintNoticeTitle } from "./title.js";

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
    this.rebuild(body);
  }

  private renderHeader(width: number): readonly string[] {
    const caption = this.caption, heading = this.heading ?? this.closeHeading;
    if (heading) return paintCaption(width, this.host.outputPad(),
      columns => [titleLine(heading, !caption && this.native._expanded, columns, this.host.paintTitle)]);
    return caption && width > 0 ? paintCaption(width, caption.paddingX, columns => caption.line.render(columns)) : [];
  }

  private activateHeader(event: TuiMouseEvent) {
    if (!this.showHeader || !this.host.isMounted(this)) return undefined;
    const caption = this.caption;
    if (caption) {
      const result = caption.region.handleMouse({ ...event, y: caption.paddingY, height: 2 * caption.paddingY + 1 });
      if (result !== undefined) {
        if (result.handled) this.host.requestRender();
        return result;
      }
    }
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (!this.native._expanded) {
      this.closeHeading = this.heading ?? (caption && {title: captionText(caption.text.split("\n", 1)[0]!).trim()});
    }
    this.setExpanded(caption ? true : !this.native._expanded);
    this.host.requestRender();
    return { handled: true };
  }

  setExpanded(value: boolean): void {
    const changed = this.native._expanded !== value;
    const opening = value && !this.native._expanded && this.native.customComponent !== undefined;
    const previousCaption = opening ? outputCard(separateNoticeBody(this.native))?.caption : undefined;
    this.native.setExpanded(value);

    // Declining an open can remove an entry or replace a message with Pi's default box.
    const nextCaption = previousCaption ? outputCard(separateNoticeBody(this.native))?.caption : undefined;
    if (opening && (this.native.customComponent === undefined || (nextCaption && nextCaption.text === previousCaption?.text)) &&
        this.host.isMounted(this)) {
      this.nativeOnly = true;
      this.native.setExpanded(false);
    }
    this.rebuild(separateNoticeBody(this.native), changed && !value);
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
    const padding = this.host.outputPad();
    // Some Pi hosts only forward the setting to specific native classes during a stream.
    if (typeof padding === "number" && typeof this.native.outputPad === "number" && padding !== this.native.outputPad &&
        this.native.setOutputPad && this.host.isMounted(this)) this.setOutputPad(padding);
    else this.rebuild();
    return super.render(width);
  }

  private rebuild(body = separateNoticeBody(this.native), foldedByHost = false): void {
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

    const rows: Component[] = this.showHeader ? [this.header] : [];
    if (!this.caption && (!sourceHeader || this.native._expanded)) rows.push(body ?? this.native);
    const presentation = body ? this.boundary.before("start", rows) : rows;
    if (presentation.length === this.children.length && presentation.every((row, i) => this.children[i] === row)) return;

    this.clear();
    for (const row of presentation) this.addChild(row);
  }
}
