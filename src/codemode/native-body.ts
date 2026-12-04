import type { NativeToolBody } from "../native-tool-body.js";

export interface Appearance { showImages: boolean; imageWidthCells: number; outputPad: number }
export interface MountedBody extends NativeToolBody {
  setExpanded(value: boolean): void;
  appearance(value: Appearance): void;
}
export interface CompletedBody extends MountedBody {
  readonly degraded?: boolean;
  suspend(value: boolean): void;
  dispose(): void;
}
