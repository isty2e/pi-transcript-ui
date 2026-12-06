import { Box, Container, MouseRegion, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { BlockBoundary, isNativeBlockSpacer, type BlockSpacing } from "../block-boundary.js";
import { paintCaption } from "../caption-text.js";
import { isRecord } from "../intent.js";
import type { NoticeHeading } from "./source.js";
import { fitNoticeTitle, type PaintNoticeTitle } from "./title.js";

interface NativeNoticeBody extends Component {
  readonly customComponent?: unknown;
  readonly _expanded: boolean;
  readonly outputPad?: number;
  hasContent?(): boolean;
  setExpanded(expanded: boolean): void;
  setOutputPad?(padding: number): void;
}

function boxedNotice(value: unknown): boolean {
  // The supported producer exposes a padded card behind its click region, unlike Pi's fallback Box.
  const box: unknown = value instanceof MouseRegion ? Object.getOwnPropertyDescriptor(value, "child")?.value : undefined;
  if (!(box instanceof Box)) return false;
  const padding: unknown = Object.getOwnPropertyDescriptor(box, "paddingY")?.value;
  if (!(typeof padding === "number" && padding > 0)) return false;
  try {
    const children: unknown = box.children;
    return Array.isArray(children) && children.length > 0;
  } catch {
    return false;
  }
}

function isNativeNotice(native: Component): native is NativeNoticeBody {
  return isRecord(native) && typeof native._expanded === "boolean" && typeof native.setExpanded === "function" &&
    (native.hasContent === undefined || typeof native.hasContent === "function") &&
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
  private useHeading = true;
  private readonly header: MouseRegion;
  private readonly boundary: BlockBoundary;

  static forNative(native: Component, heading: NoticeHeading, host: NoticeHost): OrdinaryNoticeView | undefined {
    if (!isNativeNotice(native)) return undefined;

    const body = separateNoticeBody(native);
    return body && boxedNotice(body) ? new OrdinaryNoticeView(native, heading, host, body) : undefined;
  }

  private constructor(private readonly native: NativeNoticeBody, heading: NoticeHeading, private readonly host: NoticeHost,
    body: Component) {
    super();
    this.boundary = new BlockBoundary(() => host.blockSpacing());
    this.header = new MouseRegion({
      render: width => paintCaption(width, host.outputPad(),
        columns => [titleLine(heading, this.native._expanded, columns, host.paintTitle)]),
      invalidate() {},
    }, event => {
      if (event.type !== "click" || event.button !== "left" || !this.useHeading || !host.isMounted(this)) return undefined;

      this.setExpanded(!this.native._expanded);
      host.requestRender();
      return { handled: true };
    });
    this.rebuild(body);
  }

  setExpanded(value: boolean): void {
    const openingFoldedEntry = value && !this.native._expanded && this.native.hasContent?.() === true;
    this.native.setExpanded(value);

    // Keep the existing card if expansion would erase it. Detach restores Pi's own bulk state.
    if (openingFoldedEntry && this.native.hasContent?.() === false && this.host.isMounted(this)) {
      this.useHeading = false;
      this.native.setExpanded(false);
    }
    this.rebuild();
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
    return super.render(width);
  }

  private rebuild(body = separateNoticeBody(this.native)): void {
    if (this.useHeading && (!body || !boxedNotice(body))) this.useHeading = false;

    const rows: Component[] = this.useHeading ? [this.header] : [];
    if (!this.useHeading || this.native._expanded) rows.push(body ?? this.native);

    this.clear();
    for (const row of body ? this.boundary.before("start", rows) : rows) this.addChild(row);
  }
}
