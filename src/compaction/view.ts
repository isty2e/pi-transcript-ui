import type { Component } from "@earendil-works/pi-tui";
import type { BlockSpacing } from "../block-boundary.ts";
import { bindSurface, guard } from "../transcript/pointer/target.ts";
import { NoticeView } from "../notices/pi.ts";
import type { Notice, PaintEntryTitle } from "../notices/title.ts";
import { checkpointRouteMismatch, type Checkpoint, type Route } from "./producer.ts";

export function checkpointNotice(checkpoint: Checkpoint, active: boolean, route: Route | undefined, expanded: boolean): Notice {
  const title = `Compacted from ${checkpoint.tokensBefore.toLocaleString("en-US")} tokens`;
  return {role: "compaction", heading: {title}, requested: expanded, mounted: expanded ? "body" : "folded", control: "button",
    ...(checkpointRouteMismatch(checkpoint, active, route) && {warning: "⚠ Current model cannot reuse checkpoint"})};
}

export interface CompactionViewInput {
  readonly disclosure: {expanded: boolean};
  readonly paintTitle: PaintEntryTitle;
  blockSpacing(): BlockSpacing;
  canInteract(view: CompactionView, child?: Component): boolean;
  onChange(): void;
}

export class CompactionView extends NoticeView<undefined> {
  private bodyEpoch = 0;

  constructor(private readonly input: CompactionViewInput) {
    super(input.blockSpacing, input.paintTitle);
    bindSurface(this, (width, _height, capture) => {
      const epoch = this.bodyEpoch;
      return capture.container(this, width, {capture: (child, _, height) =>
        child === this.header ? undefined : guard(capture.component(child, width, height),
          () => this.expanded && epoch === this.bodyEpoch && input.canInteract(this, child))});
    });
  }

  protected foldCommand() {
    if (this.input.canInteract(this)) return (desired: boolean) => this.applyFold(desired);
  }

  get expanded(): boolean { return this.input.disclosure.expanded; }

  setExpanded(value: boolean): void {
    if (this.input.canInteract(this)) this.applyFold(value);
  }

  private applyFold(value: boolean): void {
    if (this.expanded === value) return;
    if (!value) this.bodyEpoch++;
    this.input.disclosure.expanded = value;
    this.input.onChange();
  }

  present(notice: Notice, width: number, padding: number | undefined, body: readonly Component[], measuring = false) {
    return this.presentNotice(notice, width, padding, body, undefined, measuring);
  }
}
