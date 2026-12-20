import { Container, MouseRegion, type Component } from "@earendil-works/pi-tui";
import { BlockBoundary, type BlockSpacing } from "../block-boundary.ts";
import { bindSurface, guard, leaf } from "../transcript/pointer/target.ts";
import { paintCaption } from "../caption-text.ts";
import { fitNoticeTitle, type PaintNoticeTitle } from "../notices/title.ts";

export interface CompactionViewInput {
  readonly tokensBefore: number;
  readonly body: Component;
  readonly billing: readonly Component[];
  readonly details: readonly Component[];
  readonly initialExpanded: boolean;
  readonly paintTitle?: PaintNoticeTitle;
  outputPad?(): number | undefined;
  blockSpacing(): BlockSpacing;
  hasRouteMismatch(): boolean;
  canInteract(view: CompactionView): boolean;
  onChange(view: CompactionView, expanded: boolean): void;
}

export class CompactionView extends Container {
  private open: boolean;
  private bodyEpoch = 0;
  private readonly header: MouseRegion;
  private readonly boundary: BlockBoundary;

  constructor(private readonly input: CompactionViewInput) {
    super();
    this.open = input.initialExpanded;
    this.boundary = new BlockBoundary(() => input.blockSpacing());
    const label = `Compacted from ${input.tokensBefore.toLocaleString("en-US")} tokens`;
    let displayed = this.open;
    this.header = new MouseRegion({
      render: width => {
        displayed = this.open;
        const warning = input.hasRouteMismatch() ? " · ⚠ Current model cannot reuse checkpoint" : "";
        return paintCaption(width, input.outputPad?.(),
          columns => [fitNoticeTitle({prefix: this.open ? "▾ " : "▸ ", title: label, suffix: warning}, columns, input.paintTitle)]);
      },
      invalidate() {},
    }, event => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      if (input.canInteract(this)) this.setExpanded(!this.open);
      return { handled: true };
    });
    bindSurface(this.header, () => {
      const desired = !displayed;
      return guard(leaf(this.header, event => {
        if (event.type !== "click" || event.button !== "left") return;
        if (this.open !== desired) this.setExpanded(desired);
        return {handled: true};
      }, [this.header]), () => input.canInteract(this));
    });
    bindSurface(this, (width, _height, capture) => {
      const epoch = this.bodyEpoch;
      return capture.container(this, width, {capture: (child, _, height) =>
        child === this.header ? undefined : guard(capture.component(child, width, height),
          () => this.open && epoch === this.bodyEpoch && input.canInteract(this))});
    });
    this.rebuild();
  }

  get expanded(): boolean { return this.open; }

  setExpanded(value: boolean): void {
    if (this.open && !value) this.bodyEpoch++;
    this.open = value;
    this.rebuild();
    this.input.onChange(this, value);
  }

  private rebuild(): void {
    const rows = this.open ? [this.header, this.input.body, ...this.input.billing, ...this.input.details] : [this.header];
    this.clear();
    for (const row of this.boundary.before("start", rows)) this.addChild(row);
  }
}
