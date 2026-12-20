import type { Component, ScrollView } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import type { TranscriptAppearance } from "../transcript-appearance.ts";
import { NativeMethods, reportSafely, type CleanupOutcome } from "./hooks.ts";
import { messageWindow } from "./native-chat.ts";
import { observeSearch } from "./native-search.ts";
import { capturePassage, locatePassage, observePassageLayout, type Passage } from "./passage.ts";
import { observePointer } from "./pointer/screen.ts";
import { observeWindow } from "./window-movement.ts";
import { prepareReturn, projectWindow } from "./window-reflow.ts";

interface Screen {
  readonly mode: "fullscreen" | "regular";
  readonly terminal: { rows: number; columns: number };
  readonly layoutRoot?: unknown;
  readonly currentLayout?: unknown;
  readonly stopped?: boolean;
  readonly activeSearch?: unknown;
  readonly selectionPressActive?: boolean;
  readonly mousePressTarget?: unknown;
  readonly scrollbarDrag?: unknown;
  readonly mouseCapture?: unknown;
  getSelectionBounds?(): unknown;
  getPrimaryScrollView?(): ScrollView;
  prepareDocumentReflow?(): void;
}

interface Mode {
  readonly renderer: Screen;
  readonly documentContainer: Component;
  readonly chatContainer: Component;
  readonly transcriptScrollView?: ScrollView;
  readonly fullscreenLayoutRoot?: unknown;
  readonly isShuttingDown?: boolean;
  readonly toolOutputExpanded: boolean;
  readonly outputPad: number;
  setToolsExpanded(expanded: boolean): void;
  switchTuiMode(target: Screen["mode"], restoreProgress?: boolean, startRenderer?: boolean): boolean;
}

function supported(mode: unknown): mode is Mode {
  return isRecord(mode) && isRecord(mode.documentContainer) && isRecord(mode.chatContainer) &&
    isRecord(mode.renderer) && isRecord(mode.renderer.terminal) &&
    typeof mode.setToolsExpanded === "function" && typeof mode.switchTuiMode === "function";
}

const movements = ["scrollBy", "scrollToStart", "scrollToEnd", "scrollTo"] as const;

export function observeReading(host: unknown, report: (error: unknown) => void, assign: (run: () => void) => void = run => run()) {
  if (!supported(host)) return;
  const mode = host, chat = mode.chatContainer, document = mode.documentContainer;
  const methods = new NativeMethods(mode, ["setToolsExpanded", "switchTuiMode"]);
  const layout = observePassageLayout(document, chat);
  let viewMethods: NativeMethods | undefined;
  let releaseSearch: ReturnType<typeof observeSearch>;
  let pointer: ReturnType<typeof observePointer>;
  let movement: ReturnType<typeof observeWindow>;
  let view: ScrollView | undefined;
  let alive = true;
  let passage: Passage | undefined;
  // A passage survives a clamp. Only an explicit layout change requests another correction.
  let pending = false, changing = false;

  function reset() {
    passage = undefined;
    pending = false;
  }

  function release(result: CleanupOutcome) {
    if (result.kind === "cleanup-incomplete") reportSafely(() => report(result.failures[0]!.error));
  }

  function bindScreen() {
    const screen = mode.renderer, scroll = mode.transcriptScrollView;
    if (screen.mode !== "fullscreen" || !scroll) return;
    // The host can render queued search frames while draining input on shutdown.
    releaseSearch = observeSearch(screen, () => primaryTranscript(screen, scroll), release, report);
    if (view === scroll) pointer = observePointer(screen, scroll, document, chat,
      () => current() && primaryTranscript(screen, scroll), release, report, layout.snapshot);
  }

  function releaseScreen(handover: boolean) {
    pointer?.dispose();
    pointer = undefined;
    releaseSearch?.(handover);
    releaseSearch = undefined;
    if (movement) release(movement.release());
    movement = undefined;
  }

  function dispose() {
    releaseScreen(true);
    alive = false;
    reset();
    view = undefined;
    if (viewMethods) release(viewMethods.release());
    release(layout.release());
    release(methods.release());
  }

  function attached() {
    return alive && mode.chatContainer === chat && mode.documentContainer === document;
  }

  function current() {
    return attached() && !mode.isShuttingDown;
  }

  function bindWindow() {
    const screen = mode.renderer, scroll = view;
    if (!movement && scroll && screen.mode === "fullscreen")
      movement = observeWindow(screen, scroll, document, chat, mode,
        () => current() && mode.renderer === screen && scroll === mode.transcriptScrollView, report);
  }

  function startLocal() {
    if (!passage) return false;
    bindWindow();
    return movement?.start(passage) ?? false;
  }

  function primaryTranscript(screen: Screen, scroll: ScrollView) {
    if (!attached() || mode.renderer !== screen || screen.mode !== "fullscreen" ||
        scroll !== mode.transcriptScrollView || Reflect.get(scroll, "child") !== document) return false;
    // Before the first frame commits, Pi still reports the implicit scroll view.
    return screen.getPrimaryScrollView?.() === scroll ||
      !screen.currentLayout && !!screen.layoutRoot && screen.layoutRoot === mode.fullscreenLayoutRoot;
  }

  function available(screen: Screen, scroll: ScrollView) {
    return !mode.isShuttingDown && primaryTranscript(screen, scroll) && !screen.activeSearch && !screen.selectionPressActive &&
      !screen.getSelectionBounds?.() && !screen.mousePressTarget && !screen.scrollbarDrag && !screen.mouseCapture;
  }

  function observe(action: () => void) {
    try { action(); }
    catch (error) { reset(); reportSafely(() => report(error)); }
  }

  function capture() {
    const screen = mode.renderer;
    if (!view || !available(screen, view) || view.isFollowingEnd) return reset();
    passage ??= capturePassage(pointer?.displayed() ?? layout.current(), view.scrollTop, screen.terminal.rows);
  }

  function change(action: () => void) {
    if (!current() || mode.renderer.mode !== "fullscreen" || changing) return action();
    observe(capture);
    changing = true;
    pending = !!passage;
    try { action(); }
    catch (error) { reset(); throw error; }
    finally {
      changing = false;
      pending = !!passage && !view?.isFollowingEnd;
    }
  }

  function bindView() {
    const scroll = mode.transcriptScrollView;
    if (view === scroll) return;
    if (viewMethods) release(viewMethods.release());
    view = undefined;
    if (!scroll || Reflect.get(scroll, "child") !== document || typeof scroll.updateLayout !== "function" ||
        movements.some(key => typeof scroll[key] !== "function")) return;

    const hooks = viewMethods = new NativeMethods(scroll, [...movements, "updateLayout"]);
    for (const key of movements) {
      const move = scroll[key];
      hooks.install(key, function (this: ScrollView, ...args: unknown[]) {
        if (view === this && passage && (key !== "scrollTo" || !isRecord(args[1]) || args[1].disableFollow !== true))
          reset();
        return Reflect.apply(move, this, args);
      });
    }

    const update = scroll.updateLayout;
    hooks.install("updateLayout", function (this: ScrollView, ...args: Parameters<ScrollView["updateLayout"]>) {
      const selected = view === this ? pointer?.layout(args[0]) : undefined;
      const following = this.isFollowingEnd, rows = this.viewportHeight;
      const result = update.apply(this, args);
      if (view === this && !movement && messageWindow(chat)?.isHoldingBack) observe(bindWindow);
      if (view === this && passage) observe(() => {
        const screen = mode.renderer;
        if (!passage || !available(screen, this) || following && !changing) return reset();
        if (pending) {
          // Pi-Bolt also reports estimated heights while shifting the resident window.
          if (changing && Reflect.get(chat, "isHoldingBack")) return;
          const frame = selected ?? layout.current();
          if (changing && frame?.documentHeight !== args[0]) return;
          const top = locatePassage(frame, passage, screen.terminal.rows);
          if (!changing) pending = false;
          if (top === undefined) {
            if (!changing) reset();
            return;
          }
          if (this.scrollTop !== top || this.isFollowingEnd) this.scrollTo(top, { disableFollow: true });
        }
        if (!following && this.isFollowingEnd && rows > 0 && this.viewportHeight > rows)
          this.scrollTo(this.scrollTop, { disableFollow: true });
      });
      return result;
    });
    view = scroll;
  }

  try {
    bindView();
    observe(bindScreen);
    const bulk = mode.setToolsExpanded;
    methods.install("setToolsExpanded", function (this: Mode, expanded: boolean) {
      if (this !== mode || expanded === this.toolOutputExpanded) return bulk.call(this, expanded);
      movement?.forget();
      change(() => assign(() => bulk.call(this, expanded)));
    });

    const switchMode = mode.switchTuiMode;
    methods.install("switchTuiMode", function (this: Mode, ...args: Parameters<Mode["switchTuiMode"]>) {
      const target = args[0];
      if (this !== mode || target === mode.renderer.mode) return switchMode.apply(this, args);
      if (!current()) {
        releaseScreen(true);
        reset();
        return switchMode.apply(this, args);
      }

      let window: ReturnType<typeof prepareReturn>;
      observe(() => {
        if (args[2] === false) return;
        if (target === "regular") capture();
        else if (passage && view && !view.isFollowingEnd) {
          const { columns, rows } = mode.renderer.terminal;
          window = prepareReturn(chat, passage, view.getContentWidth(columns), rows);
        }
      });
      let switched: boolean;
      try { switched = switchMode.apply(this, args); }
      catch (error) { reset(); throw error; }
      finally { if (window?.release) release(window.release()); }
      if (switched) observe(() => {
        releaseScreen(false);
        pending = false;
        if (args[2] === false) reset();
        if (!current() || mode.renderer.mode !== target) return reset();
        if (target === "regular") return;
        bindView();
        observe(bindScreen);
        if (!passage || !view || view.isFollowingEnd) return reset();
        if (window) passage = window.resume(startLocal);
        pending = !!passage;
      });
      return switched;
    });
  } catch (error) {
    dispose();
    reportSafely(() => report(error));
    return;
  }

  return {
    reset() { reset(); layout.reset(); movement?.reset(); pointer?.reset(); },
    dispose,
    apply(previous: TranscriptAppearance, next: TranscriptAppearance, apply: () => void) {
      if (!current() || mode.renderer.mode !== "fullscreen") return apply();
      if (changing) throw new Error("Transcript layout is already changing");
      movement?.forget();
      change(() => {
        const screen = mode.renderer;
        let projected = false;
        if (Reflect.get(chat, "isHoldingBack") && screen.prepareDocumentReflow) {
          // Runs contain only messages and their separators. Tool bindings can change independently.
          if (view && !view.isFollowingEnd && available(screen, view)) {
            try {
              projected = movement?.pending ? startLocal() : projectWindow(chat, previous, next, mode.outputPad, startLocal);
            }
            catch { /* Full preparation discards the measured runs. */ }
          }
          if (!projected) screen.prepareDocumentReflow();
        }
        if (!current() || mode.renderer !== screen) throw new Error("Transcript changed during layout preparation");
        try { apply(); }
        catch (error) {
          if (projected) screen.prepareDocumentReflow?.();
          throw error;
        }
        if (projected && !messageWindow(chat)) screen.prepareDocumentReflow?.();
      });
    },
  };
}
