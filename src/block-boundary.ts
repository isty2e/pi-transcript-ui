import { Spacer, type Component } from "@earendil-works/pi-tui";
import type { AppearanceLayout } from "./transcript-appearance.js";

export type BlockSpacing = AppearanceLayout["blockSpacing"];
type BlockPosition = "start" | "continuation";

export function hasBlockGap(spacing: BlockSpacing): boolean {
  return spacing === "normal";
}

const spacerRender = Spacer.prototype.render;

export function isNativeBlockSpacer(component: Component | undefined): component is Spacer {
  return component !== undefined && Object.getPrototypeOf(component) === Spacer.prototype &&
    component.render === spacerRender && Reflect.get(component, "lines") === 1;
}

/** One optional decorative row before a visible block, never before a continuation. */
export class BlockBoundary implements Component {
  constructor(private readonly spacing: () => BlockSpacing) {}

  before(position: BlockPosition, rows: Component[]): Component[] {
    return position === "start" && rows.length ? [this, ...rows] : rows;
  }

  render(): readonly string[] {
    return hasBlockGap(this.spacing()) ? [""] : [];
  }

  invalidate(): void {}
}
