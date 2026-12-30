import type { CodemodeParent, CodeDraft } from "../codemode/pi.ts";

export type Installation = "interrupted" | "superseded" | "current";

// Preparation can call the host. Installation cannot. Notifications can
// supersede the answer, but cannot undo work or cancel another owner's notice.
export class CallBatch {
  readonly code = new Map<CodemodeParent, CodeDraft>();
  layout?: import("./rows.ts").LayoutPlan;
  regroup = false;
  private readonly writes: (() => void)[] = [];
  private readonly notifications: (() => void)[] = [];
  readingMounts = false;
  private readonly checks: (() => boolean)[] = [];

  constructor(readonly current: () => boolean) {}

  require(check: () => boolean) { this.checks.push(check); }
  stage(write: () => void) { this.writes.push(write); }
  after(notify: () => void) { this.notifications.push(notify); }

  publish(defer?: CallBatch): Installation {
    if (!this.current() || !this.checks.every(check => check())) return "interrupted";
    for (const write of this.writes) write();
    this.writes.length = this.checks.length = 0;
    this.code.clear();
    let failure: {error: unknown} | undefined;
    for (const notify of this.notifications) {
      try { if (defer) defer.after(notify); else notify(); }
      catch (error) { failure ??= {error}; }
    }
    this.notifications.length = 0;
    if (failure) throw failure.error;
    return this.current() ? "current" : "superseded";
  }
}
