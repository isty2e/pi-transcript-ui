import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSessionRuntime, AssistantMessageComponent, CustomMessageComponent, InteractiveMode, ModelRuntime,
  SessionManager, SettingsManager, ToolExecutionComponent, VERSION,
  createAgentSessionFromServices, createAgentSessionServices, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Text, TruncatedText, stripTerminalSequences, type Component,
  type MouseRegionHandler, type Terminal } from "@earendil-works/pi-tui";
import { compareSearchIndex } from "../../fixtures/search-index.js";
import { defaultSettings, singleProfileSettings } from "../../../src/settings.js";

type TuiMode = "regular" | "fullscreen";
interface WindowedChat extends Component {
  readonly prefix: readonly (Component | (() => Component))[];
  readonly mountedRows: readonly Component[];
  readonly isHoldingBack: boolean;
  completeNow(): boolean;
  ensureRowsFromEnd(rows: number, viewportHeight: number): void;
  followEnd(): void;
  clear(): void;
  addChild(child: Component): void;
  removeChild(child: Component): void;
  addDeferredChild(create: () => Component): void;
  replaceMountedChild(index: number, child: Component): void;
}
interface CompactableReply extends AssistantMessageComponent {
  compact(): boolean;
  isCompacted(): boolean;
  compactedCopy(): CompactableReply;
}
interface CompactableTool extends Component {
  readonly expanded: boolean;
  setExpanded(expanded: boolean): void;
  compact(): boolean;
  isCompacted?(): boolean;
  compactedCopy(): CompactableTool;
}
interface ModeFixture {
  readonly renderer: unknown;
  readonly transcriptScrollView: { readonly scrollTop: number; scrollToEnd(): void; scrollBy(lines: number): void };
  toggleThinkingBlockVisibility(): void;
  readonly ui: { getFocusedComponent(): Component | null };
  handleEvent(event: Record<string, unknown>): Promise<void> | undefined;
  readonly documentContainer: Component;
  readonly chatContainer: WindowedChat;
  isInitialized: boolean;
  isShuttingDown: boolean;
  bindCurrentSessionExtensions(): Promise<void>;
  renderSessionEntries(entries: ReturnType<SessionManager["buildContextEntries"]>): void;
  mountInteractiveTui(renderer: unknown, components: Component[]): void;
  switchTuiMode(mode: TuiMode, restoreProgress: boolean, startRenderer: boolean): boolean;
  setToolsExpanded(value: boolean): void;
  stop(output?: "transcript"): void;
}

const viewport = { width: 100, height: 30 };
const checkpoint = "Saved checkpoint summary";

interface PointerScreen {
  start(): void;
  showOverlay(component: Component, options: {anchor: "top-right"; width: number}): {hide(): void};
  renderNow(): void;
  getScreenLines(): string[];
  setWheelScrollLines(lines: number): void;
  isFollowingOutput: boolean;
  scrollToTop(): void;
  resetTextSelection(): void;
  selectionPressActive: boolean;
  selectionAnchor?: object;
  mousePressTarget?: object;
  mouseCapture?: object;
  lastComponentClick?: {timestamp: number};
  lastClick?: {timestamp: number};
  requestRender(): void;
  getFocusedComponent(): Component | null;
  setCopyOnSelect(enabled: boolean): void;
  copySelection(text: string): Promise<boolean>;
  openUrl(url: string): void;
}

function checkGestures(chat: WindowedChat, screen: PointerScreen, input: (data: string) => void) {
  const history: string[] = [], copies: string[] = [], urls: string[] = [];
  const {copySelection, openUrl} = screen;
  screen.copySelection = async text => { copies.push(text); return true; };
  screen.openUrl = url => { urls.push(url); };
  screen.setCopyOnSelect(true);
  const show = (body: Component) => {
    chat.clear();
    screen.resetTextSelection();
    chat.addChild(body);
    chat.addChild(new Text("Next selection", 0, 0));
    screen.requestRender();
    screen.renderNow();
    const y = screen.getScreenLines().findIndex(line => line.includes("Action")) + 1;
    assert.ok(y > 0);
    return (end: "M" | "m", button = 0, dy = 0) => input("\x1b[<" + button + ";5;" + (y + dy) + end);
  };
  const label = () => new Text("Action label", 0, 0);
  const button = (name: string) => new MouseRegion(label(), event => {
    history.push(name + ":" + event.type);
    return event.type === "click" ? {handled: true} : undefined;
  });

  try {
    // Same screen and same newly inserted child. Only an accepted press
    // lets the original parent finish without competing with the new child.
    for (const direct of [true, false]) {
      for (const interactive of [true, false]) {
        const body = new Container();
        body.addChild(interactive ? button("old") : label());
        const send = show(new MouseRegion(body, event => {
          history.push("parent:" + event.type);
          return direct || event.type === "click" ? {handled: true} : undefined;
        }));
        send("M");
        assert.equal(!!screen.mousePressTarget, direct);
        assert.equal(screen.selectionPressActive, !direct);
        history.length = 0;
        body.clear();
        body.addChild(button("new"));
        screen.requestRender();
        screen.renderNow();
        send("m");
        assert.deepEqual(history.splice(0), !direct ? [] :
          interactive ? ["parent:release"] : ["parent:release", "parent:click"]);
        assert.ok(!screen.mousePressTarget && !screen.selectionPressActive);
      }
    }

    // The parent accepts the press, but its child claims the click. Direct
    // dispatch must notify and focus inside the parent, not above it.
    const stack = (name: string) => Object.assign(new Container(), {
      handleInput() {}, onChildMouseHandled() { history.push(name); },
    });
    const inner = stack("inner"), outer = stack("outer");
    inner.addChild(new MouseRegion(label(), event => event.type === "click" ? {focus: true} : undefined));
    outer.addChild(new MouseRegion(inner, () => ({handled: true})));
    const nested = show(outer);
    nested("M"); nested("m");
    assert.deepEqual(history.splice(0), ["outer", "inner"]);
    assert.equal(screen.getFocusedComponent(), inner);

    const self: Component = {render: () => ["Action"], invalidate() {}, handleMouse(event) {
      if (event.type !== "press") history.push([event.type, event.x, event.y, event.width, event.height].join(":"));
      return {handled: true, target: {component: self, originX: 2, originY: event.screenY, width: 18, height: 1}};
    }};
    const point = show(self);
    point("M"); point("m");
    assert.deepEqual(history.splice(0), ["release:2:0:18:1", "click:2:0:18:1"]);

    const focus: Component = {render: () => [], invalidate() {}, handleInput() {}, handleMouse(event) {
      if (event.type === "release" && fail) throw new Error("Release failed");
      history.push([event.type, event.x, event.y, event.clickCount].join(":"));
      return {handled: true};
    }};
    let fail = true;
    const send = show(new MouseRegion(label(), event => ({
      handled: true, capture: true, focus: true,
      target: {component: focus, originX: 2, originY: event.screenY, width: 18, height: 1},
    })));
    send("M");
    assert.equal(screen.getFocusedComponent(), focus);
    send("m");
    assert.equal(history.length, 0);
    assert.ok(!screen.mousePressTarget && !screen.mouseCapture);
    fail = false;
    send("M"); send("m");
    // Keep this pair inside Pi's double-click interval regardless of host load.
    assert.ok(screen.lastComponentClick);
    screen.lastComponentClick.timestamp = Infinity;
    send("M"); send("m");
    assert.deepEqual(history.splice(0), ["release:2:0:", "click:2:0:1", "release:2:0:", "click:2:0:2"]);
    send("M"); send("M", 32, 1); send("m");
    assert.deepEqual(history.splice(0), ["drag:2:1:", "release:2:0:"]);

    for (const direct of [false, true]) {
      const pair = new Container();
      pair.addChild(new MouseRegion(label(), event => {
        history.push("A:" + event.type);
        return direct ? {handled: true} : undefined;
      }));
      pair.addChild(new MouseRegion(label(), event => {
        history.push("B:" + event.type);
        return {capture: event.type === "wheel", handled: true};
      }));
      const act = show(pair);
      act("M");
      act("M", 64, 1);
      assert.ok(screen.mouseCapture && !screen.selectionPressActive);
      act("m");
      assert.deepEqual(history.splice(0), ["A:press", "B:wheel", "B:release"]);
      assert.ok(!screen.mousePressTarget && !screen.mouseCapture);
    }

    // A secondary button that Pi ignores cannot retire the left selection.
    const secondary = show(button("left"));
    secondary("M");
    const anchor = screen.selectionAnchor;
    secondary("M", 2, 1); secondary("m", 2, 1);
    assert.ok(screen.selectionPressActive && anchor === screen.selectionAnchor);
    secondary("m");
    assert.deepEqual(history.splice(0), ["left:press", "left:release", "left:click"]);

    // A wheel can take the next release before Pi installs the press,
    // including when an older click is still on the stack.
    for (const {insideClick, wheelOn, capture, secondary} of [
      {insideClick: false, wheelOn: "focus", capture: false},
      {insideClick: false, wheelOn: "focus", capture: true},
      {insideClick: true, wheelOn: "press", capture: true},
      {insideClick: true, wheelOn: "press", capture: true, secondary: true},
      {insideClick: true, wheelOn: "focus", capture: true},
    ]) {
      const pair = new Container();
      const first = Object.assign(new MouseRegion(label(), event => {
        history.push("old:" + event.type);
        if (event.type === "press" && wheelOn === "press") {
          // Pi ignores the right button on the text below the controls.
          if (secondary) { act("M", 2, 3); act("m", 2, 3); }
          act("M", 64, 1);
        }
        return {handled: true, focus: wheelOn === "focus", capture};
      }), {handleInput() {}});
      let focused = false;
      Object.defineProperty(first, "focused", {get: () => focused, set(value) {
        if (value && !focused) { focused = true; act("M", 64, 1); }
      }});
      pair.addChild(first);
      pair.addChild(new MouseRegion(label(), event => {
        history.push("new:" + event.type);
        return {handled: true, capture: event.type === "wheel"};
      }));
      if (insideClick) pair.addChild(new MouseRegion(label(), event => {
        if (event.type !== "click") return;
        act("M");
        return {handled: true};
      }));
      const act = show(pair);
      if (insideClick) { act("M", 0, 2); act("m", 0, 2); }
      else act("M");
      assert.ok(screen.mouseCapture && !screen.selectionPressActive);
      act("m");
      assert.deepEqual(history.splice(0), ["old:press", "new:wheel", "new:release"]);
      assert.ok(!screen.mouseCapture && !screen.mousePressTarget);
    }

    // Release can arrive before Pi installs a selection, target or capture.
    for (const releaseOn of ["press", "focus"]) {
      const code = releaseOn === "press" ? 0 : 2;
      const region = Object.assign(new MouseRegion(label(), event => {
        history.push(event.type);
        if (event.type !== "press") return;
        if (releaseOn === "focus") return {handled: true, focus: true, capture: true};
        act("m", code);
      }), {handleInput() {}});
      let released = false;
      Object.defineProperty(region, "focused", {set(value) {
        if (value && !released) { released = true; history.push("focus"); act("m", code); }
      }});
      const act = show(region);
      act("M", code);
      assert.deepEqual(history.splice(0), releaseOn === "press" ? ["press"] : ["press", "focus"]);
      assert.ok(!screen.selectionPressActive && !screen.mousePressTarget && !screen.mouseCapture, releaseOn);
    }

    // Before Pi finishes the old release its selection is still active.
    // Releasing the new press over the old cell must not fire it again.
    const overlap = new Container();
    let started = false;
    overlap.addChild(new MouseRegion(label(), event => {
      history.push("old:" + event.type);
      if (event.type === "release" && !started) {
        started = true;
        overlapInput("M", 0, 1);
      }
      return undefined;
    }));
    overlap.addChild(new MouseRegion(label(), event => {
      history.push("new:" + event.type);
      if (event.type === "press") overlapInput("m");
      return undefined;
    }));
    const overlapInput = show(overlap);
    overlapInput("M"); overlapInput("m");
    assert.deepEqual(history.splice(0), ["old:press", "old:release", "new:press"]);
    assert.ok(!screen.selectionPressActive && !screen.mousePressTarget);

    const overlay = (handler: MouseRegionHandler) => {
      const region = new MouseRegion(new Text("Overlay", 0, 0), handler);
      const pane = screen.showOverlay(region, {anchor: "top-right", width: 12});
      screen.renderNow();
      const lines = screen.getScreenLines().map(line => stripTerminalSequences(line));
      const row = lines.findIndex(line => line.includes("Overlay"));
      assert.ok(row >= 0);
      const point = "\x1b[<0;" + (lines[row]!.indexOf("Overlay") + 1) + ";" + (row + 1);
      return {hide: () => pane.hide(), send: (end: "M" | "m") => input(point + end)};
    };

    // Both the press and its interruption stay on the overlay. The
    // selection they cancel is the only link to the transcript.
    for (const interrupt of ["release", "blur"]) {
      const left = show(button("left"));
      left("M");
      assert.ok(screen.selectionPressActive);
      const pane = overlay(event => {
        if (event.type !== "press") return;
        if (interrupt === "release") { pane.send("m"); return; }
        input("\x1b[O");
        return {handled: true, capture: true};
      });
      pane.send("M");
      assert.deepEqual(history.splice(0), ["left:press"]);
      assert.ok(!screen.selectionPressActive && !screen.mousePressTarget && !screen.mouseCapture, interrupt);
      pane.hide();
    }

    // A closing native overlay can start a new transcript gesture. Pi can
    // still try to start, finish or clear selection for the old event.
    for (const exit of ["press", "release", "click"]) {
      const act = show(new MouseRegion(label(), event => {
        history.push(event.type);
        if (event.type === "wheel") return {capture: true, handled: true};
        if (event.type === "click") return {handled: true};
      }));
      const pane = overlay(event => {
        if (event.type !== exit) return;
        pane.hide();
        screen.renderNow();
        if (exit === "press") { act("M", 64); act("m"); }
        else act("M");
        if (exit === "click") return {handled: true};
      });
      pane.send("M");
      if (exit !== "press") { pane.send("m"); act("m"); }
      assert.deepEqual(history.splice(0), exit === "press" ? ["wheel", "release"] : ["press", "release", "click"], exit);
      assert.ok(!screen.selectionPressActive && !screen.mousePressTarget && !screen.mouseCapture, exit);
    }

    // Blur cancels work in progress. A fresh press after blur still has
    // its own release, even when Pi finishes an older direct release next.
    for (const [order, expected] of [
      ["press then blur", ["press", "blur"]],
      ["blur", ["blur"]],
      ["blur then press", ["blur", "press", "release", "click"]],
    ] as const) {
      const pair = new Container();
      const first = Object.assign(new MouseRegion(label(), event => {
        if (order === "press then blur") {
          if (event.type !== "click") return;
          act("M", 0, 1);
        } else if (event.type !== "release") return {handled: true};
        history.push("blur");
        input("\x1b[O");
        if (order === "blur then press") act("M", 0, 1);
        return {handled: true, focus: true, capture: true};
      }), {handleInput() {}});
      pair.addChild(first);
      pair.addChild(new MouseRegion(label(), event => {
        history.push(event.type);
        return {handled: true};
      }));
      const act = show(pair);
      act("M"); act("m");
      assert.notEqual(screen.getFocusedComponent(), first, order);
      assert.ok(!screen.mouseCapture, order);
      if (order !== "blur") act("m", 0, 1);
      assert.deepEqual(history.splice(0), expected, order);
      assert.ok(!screen.mousePressTarget && !screen.mouseCapture);
    }

    // A click starts C. A wheel then takes capture B. B survives the
    // outer click only if C still owes a release.
    for (const stillDown of [false, true]) {
      const body = new Container();
      body.addChild(new MouseRegion(label(), event => {
        if (event.type !== "click") return;
        act("M", 0, 1);
        assert.ok(screen.selectionPressActive);
        if (!stillDown) act("m", 0, 1);
        act("M", 64, 2);
        return {handled: true};
      }));
      body.addChild(new Text("Selection C", 0, 0));
      body.addChild(new MouseRegion(label(), event => {
        history.push("B:" + event.type);
        return {handled: true, capture: event.type === "wheel"};
      }));
      const act = show(body);
      act("M"); act("m");
      assert.equal(!!screen.mouseCapture, stillDown);
      assert.ok(!screen.selectionPressActive);
      if (stillDown) act("m", 0, 1);
      assert.deepEqual(history.splice(0), stillDown ? ["B:wheel", "B:release"] : ["B:wheel"]);
      assert.ok(!screen.mouseCapture && !screen.mousePressTarget);
    }

    for (const interrupt of ["drag", "release", "click", "claim", "reenter", "none"]) {
      const act = show(new MouseRegion(label(), event => {
        history.push(event.type);
        if (event.type === interrupt) throw new Error("Failed " + interrupt);
        if (event.type === "release" && interrupt === "claim") return {handled: true, render: false};
        if (event.type === "click" && interrupt === "reenter") act("M", 0, 1);
        return event.type === "click" ? {handled: true} : undefined;
      }));
      act("M");
      if (interrupt === "drag") act("M", 32);
      act("m");
      const click = ["click", "reenter", "none"].includes(interrupt);
      assert.deepEqual(history.splice(0), ["press", interrupt === "drag" ? "drag" : "release", ...(click ? ["click"] : [])]);
      assert.equal(screen.selectionPressActive, interrupt === "reenter");
      if (interrupt !== "reenter") act("M", 0, 1);
      assert.ok(screen.selectionPressActive);
      act("M", 32);
      act("m");
      assert.ok(copies.pop()?.includes("Next"), "The next selection must finish and copy");
      assert.equal(copies.length, 0);
    }

    const hit = show(new MouseRegion(label(), event => {
      if (event.type === "press") hit("M", 0, 1);
      return {handled: true};
    }));
    hit("M");
    assert.ok(screen.selectionPressActive && !screen.mousePressTarget);
    hit("m", 0, 1);
    assert.ok(!screen.selectionPressActive && !screen.mousePressTarget);
    const select = show(label());
    select("M"); select("m");
    assert.ok(screen.lastClick);
    screen.lastClick.timestamp = Infinity;
    select("M"); select("m");
    assert.deepEqual(copies.splice(0), ["Action"]);

    const link = new Text("\x1b]8;;https://example.invalid/\x07Action link\x1b]8;;\x07", 0, 0);
    const follow = show(new MouseRegion(link, event => {
      history.push(event.type);
      return undefined;
    }));
    follow("M"); follow("m");
    assert.deepEqual(urls, ["https://example.invalid/"]);
    assert.deepEqual(history, ["press", "release"]);
  } finally {
    screen.copySelection = copySelection;
    screen.openUrl = openUrl;
    screen.setCopyOnSelect(false);
    screen.resetTextSelection();
  }
}

function checkComposition(chat: WindowedChat, screen: PointerScreen, input: (data: string) => void,
    emptyReply: AssistantMessageComponent) {
  const actions: string[] = [];
  const tail = new Text("Tail", 0, 0);
  const press = () => {
    const y = screen.getScreenLines().findIndex(line => line.includes("Action")) + 1;
    assert.ok(y > 0);
    for (const end of ["M", "m"]) input("\x1b[<0;7;" + y + end);
  };
  const refresh = () => { screen.requestRender(); screen.renderNow(); };
  const panel = new Container();
  panel.addChild(new MouseRegion(new Text("Action " + "x".repeat(73), 0, 0), event => {
    if (event.type === "click") actions.push("height:" + event.height);
    return {handled: true};
  }));
  chat.clear();
  chat.addChild(panel);
  chat.addChild(tail);
  refresh();
  assert.ok(panel.render(70).length > 1);
  press();
  tail.setText("New tail");
  refresh();
  press();
  assert.deepEqual(actions.splice(0), ["height:1", "height:1"]);

  // Measuring an empty body cannot move the button below it. A renderer
  // taking over the body can claim that cell only after the next paint.
  const button = (name: string) => new MouseRegion(new Text("Action " + name, 0, 0), event => {
    if (event.type === "click") actions.push(name);
    return {handled: true};
  });
  chat.clear();
  chat.addChild(emptyReply);
  chat.addChild(button("below"));
  refresh();
  const body: Container = Reflect.get(emptyReply, "content");
  const width = Reflect.get(emptyReply, "lastRendered").width;
  assert.equal(body.render(width - 9).length, 0);
  refresh();
  assert.equal(Reflect.get(body, "rendered").width, width);
  const inside = button("inside");
  Object.assign(body, {render: inside.render.bind(inside), handleMouse: inside.handleMouse.bind(inside)});
  press();
  refresh();
  press();
  assert.deepEqual(actions.splice(0), ["below", "inside"]);

  // A render can replace a button without changing the parent's live lines.
  let sequence = 0;
  const buttons = new Container();
  const action = new MouseRegion({
    render() {
      const id = ++sequence;
      Reflect.set(action, "onMouse", (event: {type: string}) => {
        if (event.type === "click") actions.push("button:" + id);
        return {handled: true};
      });
      return ["Action"];
    },
    invalidate() {},
  }, () => undefined);
  buttons.addChild(action);
  chat.clear();
  chat.addChild(new MouseRegion(buttons, () => undefined));
  chat.addChild(tail);
  refresh();
  const old = sequence;
  buttons.render(70);
  press();
  assert.equal(actions.length, 0, "A standalone render cannot publish the replacement");
  refresh();
  assert.ok(sequence > old);
  const painted = sequence;
  press();
  assert.deepEqual(actions.splice(0), ["button:" + painted]);
  assert.equal(sequence, painted, "Targeting must not render the button");

  // Custom placement cannot borrow Container's recursive hit test. A
  // passive subtree still leaves the outer action available.
  class Custom extends Container {
    override render(width: number) { return [...super.render(width)].reverse(); }
  }
  const custom = new Custom();
  custom.addChild(new Text("Action", 0, 0));
  chat.clear();
  chat.addChild(new MouseRegion(custom, event => {
    if (event.type === "press") return;
    actions.push("outer:" + event.type);
    return {handled: event.type !== "release"};
  }));
  refresh();
  press();
  assert.deepEqual(actions.splice(0), ["outer:release", "outer:click"]);
  custom.addChild(new MouseRegion(new Text("Action", 0, 0), event => {
    actions.push("inner:" + event.type);
    return {handled: true};
  }));
  refresh();
  press();
  const first = screen.getScreenLines().findIndex(line => line.includes("Action")) + 1;
  input("\x1b[<64;7;" + first + "M");
  assert.deepEqual(actions.splice(0), ["outer:wheel"]);

  // Own children shadow Pi's internal list; neither a thrown notification
  // nor a retired button takes away the independent region's wheel claim.
  const stack = new Container(), box = new Box(2, 1);
  const dispatch = new MouseRegion(new Text("Action", 0, 0), event => {
    actions.push("child:" + event.type);
    return undefined;
  });
  Object.defineProperty(box, "children", {value: [dispatch], configurable: true});
  const region = new MouseRegion(box, event => {
    actions.push([event.type, event.x, event.y].join(":"));
    return {handled: true};
  });
  Object.defineProperty(stack, "children", {value: [region], configurable: true});
  Object.assign(stack, {onChildMouseHandled() { actions.push("notified"); throw new Error("Notification failed"); }});
  chat.clear();
  chat.addChild(stack);
  refresh();
  const at = screen.getScreenLines().findIndex(line => line.includes("Action")) + 1;
  assert.ok(at > 0);
  const wheel = "\x1b[<64;7;" + at + "M";
  input(wheel);
  box.children[0] = new MouseRegion(new Text("Action", 0, 0), () => {
    actions.push("replacement");
    return {handled: true};
  });
  input(wheel);
  assert.deepEqual(actions, ["child:wheel", "wheel:6:1", "notified", "wheel:6:1", "notified"]);
}

async function checkReading(mode: ModeFixture, created: () => number, use: (name: string) => Promise<void>) {
  const chat = mode.chatContainer;
  const screen = () => mode.renderer as {
    readonly isFollowingOutput: boolean;
    start(): void;
    renderNow(): void;
    getScreenLines(): string[];
    scrollBy(rows: number): void;
    scrollToBottom(): void;
  };
  const draw = () => {
    screen().renderNow();
    return screen().getScreenLines().map(line => stripTerminalSequences(line).slice(0, viewport.width - 1).trim());
  };
  const message = /(?:Question|Answer) \d+/;
  const atTop = (lines = draw()) => lines[0]?.match(message)?.[0];
  const visibleMessages = (lines = draw()) =>
    lines.flatMap((line, row) => message.test(line) ? [{row, line}] : []);
  const distance = 720;

  screen().start();
  draw();
  const initial = created();
  for (const profile of ["Untimed", "Default"]) {
    await use(profile);
    draw();
    assert.ok(screen().isFollowingOutput);
    assert.equal(created(), initial, "Changing tool timing should not construct earlier messages");
    assert.ok(chat.isHoldingBack);
  }

  screen().scrollBy(-distance);
  const first = draw();
  const cold = created() - initial;

  // Looking at a nearer interval or pressing End twice does not change the layout.
  screen().scrollToBottom();
  draw();
  screen().scrollBy(-60);
  draw();
  screen().scrollToBottom();
  draw();
  screen().scrollToBottom();
  draw();
  const atEnd = created();
  screen().scrollBy(-distance);
  assert.deepEqual(visibleMessages(), visibleMessages(first));
  assert.ok(created() - atEnd < cold, "Revisiting the same interval should construct fewer messages");

  // Start at content, so moving away and back cannot pick a new passage in the former padding.
  const start = first.findIndex(line => line.includes("Question "));
  assert.ok(start >= 0 && chat.isHoldingBack);
  screen().scrollBy(start);
  const before = draw();
  const passage = atTop(before);
  assert.ok(passage);
  const samePassage = ({line}: {line: string}) => line.match(message)?.[0] === passage;

  const whileReading = created();
  await use("Untimed");
  assert.deepEqual(visibleMessages(), visibleMessages(before));
  assert.equal(created(), whileReading, "Replacing tool bindings should preserve measured history");
  assert.ok(chat.isHoldingBack);

  await use("Compact");
  const compact = draw();
  assert.equal(atTop(compact), passage);
  assert.ok(visibleMessages(compact).length > visibleMessages(before).length);
  assert.ok(chat.isHoldingBack, "Same-width spacing changes should leave the history windowed");

  screen().scrollBy(90);
  const later = visibleMessages();
  assert.ok(later.length && !later.some(samePassage));
  screen().scrollBy(-90);
  assert.equal(atTop(), passage, "Scrolling used a stale measured interval");

  async function interrupt(action: () => void | Promise<void>) {
    const replace = chat.replaceMountedChild;
    let failed = false;
    chat.replaceMountedChild = function (i, child) {
      replace.call(this, i, child);
      if (!failed) {
        failed = true;
        throw new Error("Interrupted after replacing a measured row");
      }
    };
    try { await action(); }
    finally { chat.replaceMountedChild = replace; }
    assert.ok(failed);
  }
  await interrupt(() => use("Default"));
  assert.deepEqual(visibleMessages(), visibleMessages(before));
  assert.ok(!chat.isHoldingBack, "An interrupted projection requires native full preparation");

  assert.ok(mode.switchTuiMode("regular", false, true));
  screen().renderNow();
  assert.ok(!chat.isHoldingBack);
  assert.ok(mode.switchTuiMode("fullscreen", false, true));
  assert.equal(atTop(), passage);
  assert.ok(chat.isHoldingBack, "Returning with a permanent scrollbar should not pin the document");

  await use("Marked");
  assert.equal(atTop(), passage);
  assert.ok(chat.isHoldingBack, "Changing the wrap width should keep the reading window");

  screen().scrollBy(140);
  const scrolled = visibleMessages();
  assert.ok(scrolled.length > 0 && !scrolled.some(samePassage));
  screen().scrollBy(-140);
  assert.equal(atTop(), passage);
  screen().scrollBy(140);
  chat.completeNow();
  assert.deepEqual(visibleMessages(), scrolled);
  assert.ok(!chat.isHoldingBack);

  screen().scrollBy(-140);
  draw();
  assert.ok(mode.switchTuiMode("regular", false, true));
  await use("Compact");
  screen().renderNow();
  assert.ok(mode.switchTuiMode("fullscreen", false, true));
  draw();
  await use("Marked");
  assert.equal(atTop(), passage);
  await interrupt(() => screen().scrollBy(140));
  assert.deepEqual(visibleMessages(), scrolled);
  assert.ok(!chat.isHoldingBack);

  screen().scrollToBottom();
  draw();
  screen().scrollBy(-distance);
  draw();
  screen().scrollToBottom();
  draw();
  mode.toggleThinkingBlockVisibility();
  draw();
  screen().scrollBy(-distance);
  const visibleThinking = visibleMessages();
  assert.ok(visibleThinking.length);

  // Compare the same distance on the complete, newly laid out document.
  chat.completeNow();
  assert.deepEqual(visibleMessages(), visibleThinking);
  mode.transcriptScrollView.scrollToEnd();
  mode.transcriptScrollView.scrollBy(-distance);
  assert.deepEqual(visibleMessages(), visibleThinking);

  const renderer = screen();
  Reflect.get(renderer, "toggleSearch").call(renderer);
  const search = Reflect.get(renderer, "activeSearch");
  compareSearchIndex(new (Object.getPrototypeOf(search.index).constructor)());
  const nativeLookup = Object.getPrototypeOf(search.index).search;
  Reflect.get(renderer, "updateSearchQuery").call(renderer, "Question 19");
  draw();
  assert.equal(search.matches.length, 11);
  assert.notEqual(search.index.search, nativeLookup, "Expected accelerated search after the mode round trip");

  function navigate(direction: number) {
    Reflect.get(renderer, "navigateSearch").call(renderer, direction);
    draw();
    return search.selectedIndex;
  }
  const steps = (10 - search.selectedIndex + 11) % 11;
  for (let i = 0; i < steps; i++) navigate(1);
  assert.equal(search.selectedIndex, 10);
  const key = search.selectedKey, hit = search.matches[10];
  chat.addChild({ render: () => ["Question 19 appended"], invalidate() {} });
  draw();
  assert.equal(search.matches.length, 12);
  assert.equal(search.component.resultCount, 12);
  assert.equal(search.selectedIndex, 10);
  assert.equal(search.selectedKey, key);
  assert.equal(search.matches[10], hit);
  assert.equal(navigate(1), 11);
  assert.equal(navigate(-1), 10);
  assert.equal(search.selectedKey, key);
  assert.notEqual(search.index.search, nativeLookup);

  Reflect.get(renderer, "updateSearchQuery").call(renderer, "Question 190");
  assert.ok(draw().some(line => line.includes("Question 190")));
  assert.equal(search.matches.length, 1);
  Reflect.get(renderer, "closeSearch").call(renderer);
  assert.equal(search.index.search, nativeLookup, "Closing search must restore the native operation");
}

function noticeCases() {
  const builds: string[] = [], clicks: string[] = [];
  let onClose: (() => void) | undefined;
  let activation: "decline" | "handle" | "expose" = "decline";
  let supply: "normal" | "folded" | "no body" | "withdrawn" = "normal";

  function card(id: string, expanded: boolean) {
    builds.push(id + (expanded ? ":open" : ":close"));
    if (!expanded) onClose?.();
    if (supply === "withdrawn" || (expanded && supply === "no body")) return;

    const box = new Box(1, 1);
    let open = expanded && supply !== "folded";
    const update = () => {
      box.clear();
      box.addChild(open ? new Text("Body " + id, 0, 0) : new TruncatedText("Notice " + id, 0, 0));
    };
    update();
    return new MouseRegion(box, event => {
      if (id === "hidden" && event.type === "press") return {handled: true};
      if (event.type !== "click") return;
      clicks.push(id + (open ? ":body" : ":caption"));
      if (!open && activation === "handle") return {handled: true};
      if (!open && activation === "decline") return;
      open = !open;
      update();
      if (!open) return {handled: true};
    });
  }

  function register(api: ExtensionAPI) {
    api.registerEntryRenderer<string>("fixture-notice", (entry, {expanded}) => card(entry.data!, expanded));
    api.registerEntryRenderer("vm-binding-status", (_, {expanded}) => card("hidden", expanded));
    api.registerMessageRenderer("fixture-message", (_, {expanded}) => card("message", expanded));
  }

  function check(mode: ModeFixture, manager: SessionManager, screen: PointerScreen, input: (data: string) => void) {
    const chat = mode.chatContainer;
    const lines = () => screen.getScreenLines().map(line => stripTerminalSequences(line).trim());
    const click = (label: string) => {
      const y = lines().indexOf(label) + 1;
      assert.ok(y > 0, "Missing " + label + " in " + lines().filter(Boolean).join(" / "));
      if (screen.lastClick) screen.lastClick.timestamp = 0;
      input("\x1b[<0;6;" + y + "M");
      input("\x1b[<0;6;" + y + "m");
      screen.renderNow();
    };
    const show = (...ids: string[]) => {
      chat.clear();
      mode.setToolsExpanded(false);
      supply = "normal";
      for (const id of ids) {
        if (id === "message") manager.appendCustomMessageEntry("fixture-message", "Stored message", true);
        else if (id === "source") manager.appendCustomEntry("vm-binding-status",
          {protocol: 1, id, title: "Binding report", content: "details"});
        else manager.appendCustomEntry("fixture-notice", id);
      }
      mode.renderSessionEntries(manager.buildContextEntries().slice(-ids.length));
      mode.transcriptScrollView.scrollToEnd();
      screen.renderNow();
      builds.length = clicks.length = 0;
    };
    const foldLocally = () => {
      show("A", "B");
      mode.setToolsExpanded(true);
      screen.renderNow();
      click("Body A");
      assert.deepEqual(clicks.splice(0), ["A:body"]);
      assert.ok(lines().includes("Notice A") && lines().includes("Body B"));
      builds.length = 0;
    };

    for (const action of ["decline", "handle", "expose"] as const) {
      foldLocally();
      activation = action;
      click("Notice A");
      assert.deepEqual(clicks.splice(0), ["A:caption"]);
      assert.deepEqual(builds.splice(0), action === "decline" ? ["A:close", "A:open"] : []);
      assert.ok(lines().includes(action === "handle" ? "Notice A" : "Body A") && lines().includes("Body B"));
      if (action === "decline") {
        click("▾ Notice A");
        assert.deepEqual(builds, ["A:close"]);
        assert.ok(lines().includes("Notice A") && lines().includes("Body B"));
      }
    }

    // Bulk Open can repeat the same one-line body that a local action already exposed.
    show("A");
    activation = "expose";
    click("Notice A");
    assert.ok(lines().includes("Body A"));
    assert.deepEqual(builds, []);
    mode.setToolsExpanded(true);
    screen.renderNow();
    click("Body A");
    activation = "decline";
    click("Notice A");
    assert.deepEqual(builds, ["A:open", "A:close", "A:open"]);

    show("message", "B");
    click("Notice message");
    click("Body message");
    builds.length = 0;
    // Pi ignores repeated requests. A renderer trace alone cannot distinguish one from no request.
    const setter = CustomMessageComponent.prototype.setExpanded, requests: boolean[] = [];
    CustomMessageComponent.prototype.setExpanded = function (value) {
      requests.push(value);
      setter.call(this, value);
    };
    try { mode.setToolsExpanded(true); }
    finally { CustomMessageComponent.prototype.setExpanded = setter; }
    screen.renderNow();
    assert.deepEqual(requests, [true]);
    assert.deepEqual(builds, ["B:open"]);
    assert.ok(lines().includes("Notice message") && lines().includes("Body B"));

    for (const interrupt of ["replace", "collapse"]) {
      foldLocally();
      onClose = () => {
        onClose = undefined;
        if (interrupt === "collapse") mode.setToolsExpanded(false);
        else { chat.clear(); chat.addChild(new Text("Replacement", 0, 0)); }
      };
      click("Notice A");
      assert.deepEqual(builds, interrupt === "collapse" ? ["A:close", "B:close"] : ["A:close"]);
      assert.ok(lines().includes(interrupt === "collapse" ? "Notice A" : "Replacement"));
      if (interrupt === "collapse") {
        click("Notice A");
        assert.ok(lines().includes("Body A") && lines().includes("Notice B"));
      }
    }

    show("source");
    click("▸ Binding report");
    assert.deepEqual(clicks, [], "The replacement heading must not activate hidden renderer controls");
    assert.ok(lines().includes("Body hidden"));

    for (const response of ["folded", "no body", "withdrawn"] as const) {
      foldLocally();
      const compact = lines().indexOf("Notice A");
      supply = response;
      click("Notice A");
      assert.deepEqual(builds, response === "folded" ? ["A:close", "A:open"] : ["A:close", "A:open", "A:close"]);
      assert.deepEqual(lines().filter(line => line.includes("Notice A")), response === "withdrawn" ? [] : ["Notice A"]);
      if (response !== "withdrawn") {
        assert.equal(lines().indexOf("Notice A"), compact + 1, "Keep the native card padding");
        activation = "expose";
        click("Notice A");
        assert.ok(lines().includes("Body A"), "The current native card must keep its controls");
        activation = "decline";
      }
      assert.ok(lines().includes("Body B"));
    }
    show("message");
    supply = "withdrawn";
    mode.setToolsExpanded(true);
    screen.renderNow();
    assert.deepEqual(builds, ["message:open", "message:close"]);
    assert.ok(lines().includes("Stored message") && !lines().includes("Notice message"));
  }
  return {register, check};
}

async function checkWindowing(directory: string, scenario: TuiMode | "reading" | "reused" | "wheel" | "notices" | "demand" | "items" | "flat"): Promise<void> {
  const code = scenario === "items" || scenario === "flat";
  const installation = process.env.PI_TRANSCRIPT_UI_TEST_PACKAGE;
  assert.ok(installation, "Missing transcript package to load");
  const initial = scenario === "regular" ? "regular" : "fullscreen";
  mkdirSync(directory, { recursive: true });
  const manager = SessionManager.inMemory(directory);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user = manager.appendMessage({ role: "user", timestamp: 1, content: [{type: "text", text: "Read the fixture files"}] });
  const compactionEntryId = manager.appendCompaction(checkpoint, user, 42_123);
  const displayType = "codex-native-compaction-display";
  const detail = (content: string) => manager.appendCustomEntry(displayType, { compactionEntryId, content });
  const readRequest = (i: number, id = "saved-" + i): Parameters<AssistantMessageComponent["updateContent"]>[0] => ({
    role: "assistant", timestamp: 2, api: "openai-completions", provider: "fixture", model: "fixture",
    usage, stopReason: "toolUse", content: [{ type: "toolCall", id, name: "read", arguments: { path: "saved-" + i + ".txt" } }],
  });
  const appendRead = (i: number, id = "saved-" + i) => {
    const request = readRequest(i, id);
    if (scenario === "flat" && i === 0) request.content.unshift({type: "text", text: "A separate group"});
    manager.appendMessage(request);
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", timestamp: 3,
      content: [{ type: "text", text: "SAVED BODY " + i }], isError: false });
  };
  const appendExec = (id: string) => {
    const name = "exec", child = id + "/1", input = {path: id + ".txt"};
    manager.appendMessage({...readRequest(0), content: [{type: "toolCall", id, name, arguments: {code: "read()"}}]});
    let reads = 0;
    const preview = {type: "text" as const, text: "PREVIEW " + id};
    const traces = [{id: "trace-" + id, name: "read", status: "done", nativeCallIds: [child], input,
      result: {content: [preview]}}];
    const calls = [{id: child, name: "read", status: "ok" as const, arguments: input}];
    manager.appendMessage({role: "toolResult", toolName: name, toolCallId: id, timestamp: 3, isError: false,
      content: [{type: "text", text: "OUTPUT " + id}],
      details: {codeMode: true, cellId: id, status: "result", statusPrefix: false,
        get traces() { reads++; return traces; }},
      nestedCalls: {complete: true, calls}});
    return {reads: () => reads, preview, traces, calls};
  };
  const earlierCode = code && appendExec("earlier");
  if (scenario === "items") manager.appendMessage({role: "user", timestamp: 4, content: "A separate group"});
  if (scenario === "reused") {
    appendRead(1, "same");
    manager.appendMessage({role: "user", timestamp: 4, content: "Read another file"});
    appendRead(2, "same");
  } else for (let i = 0; i < 32; i++) appendRead(i);
  const recentCode = code && appendExec("recent");
  const savedReply: Parameters<AssistantMessageComponent["updateContent"]>[0] = {
    role: "assistant", timestamp: 4, api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason: "stop",
    content: [{ type: "text", text: "Saved prose before thinking" }, { type: "thinking", thinking: "Saved reasoning" }],
  };
  const replyId = scenario === "reused" ? user : manager.appendMessage(savedReply);
  const list = new Container();
  const notices = scenario === "notices" ? noticeCases() : undefined;
  const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null,
    modelsStorePath: join(directory, "models"), refreshOnCreate: false });
  const services = await createAgentSessionServices({ cwd: directory, agentDir: directory, modelRuntime,
    settingsManager: SettingsManager.inMemory({ theme: "dark", outputPad: 0, hideThinkingBlock: true,
      ...(scenario === "reading" ? { fullscreenScrollbar: "always" as const } : {}) }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [(api: ExtensionAPI) => {
        notices?.register(api);
        if (code) api.registerTool({name: "exec", label: "Exec", description: "Display only",
          parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
          execute: async () => { throw Error("Unexpected execution"); },
          renderCall: () => new Text("Call", 0, 0), renderResult: () => new Text("Native result", 0, 0)});
        if (scenario === "wheel") api.registerTool({name: "innerlist", label: "List", description: "Display only",
          parameters: {type: "object", properties: {}},
          execute: async () => { throw Error("Unexpected execution"); },
          renderCall: () => new Text("List", 0, 0), renderResult: () => list});
        api.registerEntryRenderer<{content: string}>(displayType, (entry, {expanded}) =>
          new Text(expanded ? entry.data!.content : "Standalone detail", 0, 0));
      }],
      additionalExtensionPaths: [installation] } });
  const model = { id: "fixture", name: "fixture", model: "fixture", provider: "fixture", api: "openai-completions" as const,
    baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text" as const], contextWindow: 10_000, maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model,
    tools: scenario === "wheel" ? ["read", "innerlist"] : code ? ["read", "exec"] : ["read"] });
  const owner = new AgentSessionRuntime(session, services, async () => { throw Error("Unexpected session replacement"); });
  let writes: string[] | undefined;
  let input: ((data: string) => void) | undefined, terminalRows = viewport.height;
  const terminal: Terminal = { columns: viewport.width, get rows() { return terminalRows; }, kittyProtocolActive: false,
    start(onInput) { input = onInput; }, stop() {}, drainInput: async () => {}, write(text) { writes?.push(text); }, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
  const options = { terminal, tuiMode: initial } as const;
  const mode = new InteractiveMode(owner, options) as unknown as ModeFixture;
  mode.mountInteractiveTui(mode.renderer, [mode.documentContainer]);
  mode.isInitialized = true;
  const chat = mode.chatContainer;
  const nativeDefer = chat.addDeferredChild;
  const peerDefer = (create: () => Component) => nativeDefer.call(chat, create);
  const draw = () => stripTerminalSequences(chat.render(viewport.width).join("\n"));
  const checkGap = (frame: string, prose: string, after: string) => {
    const lines = frame.split("\n").map(line => line.trim());
    const start = lines.indexOf(prose), end = lines.indexOf(after);
    assert.ok(start >= 0 && end > start, "The original reply and its thinking must be visible");
    assert.deepEqual(lines.slice(start + 1, end), ["MARKDOWN DECORATION", ""], "One blank follows the decorated prose");
    return { height: lines.length, label: end };
  };
  const click = (height: number, y: number) => chat.handleMouse?.({
    type: "click", button: "left", x: 5, y, width: viewport.width, height, screenX: 5, screenY: y,
    shift: false, alt: false, ctrl: false,
  });
  const relocateTools = (before?: string) => {
    const moves: { index: number; original: CompactableTool }[] = [];
    for (const [index, row] of chat.mountedRows.entries()) {
      if (!(row instanceof ToolExecutionComponent)) continue;
      const original = row as unknown as CompactableTool;
      // A relocated member can still be compacted when the whole group moves.
      if (original.isCompacted?.() || original.compact()) moves.push({ index, original });
    }
    if (before !== undefined) assert.equal(draw(), before, "In-place compaction changed the tool layout");
    return moves.map(({ index, original }) => {
      const copy = original.compactedCopy();
      chat.replaceMountedChild(index, copy);
      assert.notEqual(copy, original);
      const mounted = chat.mountedRows[index];
      assert.notEqual(mounted, original);
      assert.ok(mounted instanceof ToolExecutionComponent);
      assert.equal(Reflect.get(mounted, "toolCallId"), Reflect.get(copy, "toolCallId"));
      return { original, copy };
    });
  };
  const replay = () => { chat.clear(); mode.renderSessionEntries(manager.buildContextEntries()); };
  const group = /Read (?:32 files|\(32 calls)/;

  try {
    const settings = defaultSettings();
    if (code) settings.display.codemode = scenario;
    if (scenario === "regular") settings.grouping.style = "same-operation";
    if (scenario === "wheel") settings.grouping.exploration.push("innerlist");
    settings.display.toolOutputSpacing = initial === "fullscreen" ? "inline" : "native";
    let file = singleProfileSettings(settings);
    if (scenario === "reading") {
      const compact = structuredClone(settings);
      compact.display.blockSpacing = "compact";
      compact.display.userMessagePadding = "flush";
      const marked = structuredClone(settings);
      marked.display.messageAppearance = "codex";
      const untimed = structuredClone(settings);
      untimed.display.toolDuration = false;
      file = { ...file, profiles: [...file.profiles,
        {id: "untimed", name: "Untimed", settings: untimed},
        {id: "compact", name: "Compact", settings: compact}, {id: "marked", name: "Marked", settings: marked}] };
    }
    writeFileSync(process.env.PI_TRANSCRIPT_UI_SETTINGS!, JSON.stringify({ version: 2, ...file }));
    await mode.bindCurrentSessionExtensions();

    if (earlierCode && recentCode) {
      replay();
      let afterBodies: (() => void) | undefined;
      const paint = Reflect.get(chat, "renderLiveChildren");
      Object.defineProperty(chat, "renderLiveChildren", {configurable: true, value(width: number) {
        const rows = paint.call(this, width);
        const action = afterBodies;
        afterBodies = undefined;
        action?.();
        return rows;
      }});
      mode.setToolsExpanded(true);
      draw();
      const first = draw();
      assert.ok(chat.isHoldingBack && earlierCode.reads() && recentCode.reads(), "Both lists must have been read");
      const earlier = chat.prefix.find(row => Reflect.get(row, "toolCallId") === "earlier");
      assert.ok(earlier && typeof earlier !== "function", "The first execution must be in the prefix");
      assert.match(first, /PREVIEW recent/);
      assert.doesNotMatch(first, /PREVIEW earlier/);
      const before = earlierCode.reads(), recent = recentCode.reads();
      draw();
      assert.equal(earlierCode.reads(), before, "An open but offscreen list must not be read on every draw");
      assert.equal(recentCode.reads(), recent, "An unchanged visible list must not be read on every draw");

      const earlierOutput = () => stripTerminalSequences(earlier.render(viewport.width).join("\n"));
      assert.match(earlierOutput(), /PREVIEW earlier/);
      mode.setToolsExpanded(false);
      assert.doesNotMatch(earlierOutput(), /PREVIEW earlier/);
      mode.setToolsExpanded(true);
      const assigned = earlierCode.reads();
      assert.ok(chat.prefix.includes(earlier));
      assert.match(draw(), /PREVIEW recent/);
      assert.equal(earlierCode.reads(), assigned, "A bulk command does not require a second read of a held list");
      assert.match(earlierOutput(), /PREVIEW earlier/);

      const screen = mode.renderer as PointerScreen;
      screen.start();
      screen.requestRender();
      screen.renderNow();
      assert.ok(input);
      const pressHeader = (file: string) => {
        const y = screen.getScreenLines().findIndex(line => {
          const text = stripTerminalSequences(line);
          return /[▸▾] Read /.test(text) && text.includes(file);
        });
        assert.ok(y >= 0, file + " header must be visible");
        const mouse = "\x1b[<0;6;" + (y + 1);
        input!(mouse + "M");
        return () => { input!(mouse + "m"); screen.renderNow(); };
      };
      const distant = earlierCode.reads();
      for (const [file, body] of [["saved-31.txt", "SAVED BODY 31"], ["recent.txt", "PREVIEW recent"]] as const) {
        const release = pressHeader(file);
        screen.requestRender();
        screen.renderNow();
        release();
        assert.ok(!draw().includes(body), "The pressed row must fold");
        pressHeader(file)();
        assert.ok(draw().includes(body), "The next click must reopen the same row");
      }
      assert.equal(earlierCode.reads(), distant, "Press, release and repaint must leave unrelated lists alone");

      const edge = draw().split("\n").length;
      const held = chat.prefix.length, beforeScroll = earlierCode.reads();
      chat.ensureRowsFromEnd(edge, 3);
      assert.ok(chat.prefix.length < held && chat.prefix.includes(earlier), "A short scroll must grow the window");
      assert.match(draw(), /PREVIEW recent/);
      assert.equal(earlierCode.reads(), beforeScroll, "Do not decode the distant list for a few new rows");
      chat.followEnd();
      draw();

      // With the direct Reads folded, many adjacent slots contribute no lines.
      const filler = new Text("Temporary line\n".repeat(120), 0, 0);
      chat.addChild(filler);
      mode.setToolsExpanded(false);
      chat.ensureRowsFromEnd(1_000, viewport.height);
      const captions = draw().split("\n");
      const cut = captions.findIndex(line => /Read (?:3[23] files|\(3[23] calls)/.test(line));
      assert.ok(cut >= 0, "Expected a heading for the group of saved Reads");
      if (captions[cut]!.includes("▾")) click(captions.length, cut);
      assert.doesNotMatch(draw(), /saved-31\.txt/);
      (earlier as CompactableTool).setExpanded(true);
      chat.followEnd();
      draw();
      const foldedHeight = draw().split("\n").length;
      assert.ok(chat.prefix.includes(earlier));
      earlierCode.preview.text = "BEHIND FOLDED ROWS";
      earlier.invalidate();
      chat.ensureRowsFromEnd(foldedHeight, 22);
      assert.ok(chat.mountedRows.includes(earlier));
      assert.match(draw(), /BEHIND FOLDED ROWS/);

      chat.removeChild(filler);
      mode.setToolsExpanded(true);
      chat.followEnd();
      draw();
      screen.requestRender();
      screen.renderNow();

      // Pi-Bolt asks for the same interval on every streaming frame while reading above the tail.
      const checkWindow = () => chat.ensureRowsFromEnd(viewport.height + 1, viewport.height);
      checkWindow();
      draw();
      const buffered = earlierCode.reads();
      checkWindow();
      draw();
      assert.ok(chat.prefix.includes(earlier));
      assert.equal(earlierCode.reads(), buffered, "Reusing the native window must not reread the held list");

      const tail = new Text("Initial line", 0, 0);
      chat.addChild(tail);
      draw();
      checkWindow();
      draw();
      const steady = earlierCode.reads();
      tail.setText("Initial line\nStreamed line");
      draw();
      chat.ensureRowsFromEnd(viewport.height + 2, viewport.height);
      assert.match(draw(), /Streamed line/);
      assert.ok(chat.prefix.includes(earlier));
      assert.equal(earlierCode.reads(), steady, "Remeasuring mounted rows must not decode a held list");

      // Start with enough height for Pi to stay within the mounted rows.
      tail.setText("Long line\n".repeat(512));
      draw();
      earlierCode.preview.text = "NESTED PREVIEW\nSECOND LINE";
      earlier.invalidate();
      chat.ensureRowsFromEnd(1_000, viewport.height);
      assert.ok(chat.mountedRows.includes(earlier));
      const moved = draw();
      assert.match(moved, /NESTED PREVIEW/);
      assert.match(moved, /SECOND LINE/);
      chat.followEnd();
      draw();
      assert.ok(chat.prefix.includes(earlier));

      // An unexpected shrink after discovery can also force Pi to prepend.
      tail.setText("Short line");
      earlierCode.preview.text = "MEASURED PREVIEW";
      earlier.invalidate();
      chat.ensureRowsFromEnd(360, viewport.height);
      assert.ok(chat.mountedRows.includes(earlier));
      assert.match(draw(), /MEASURED PREVIEW/);
      chat.followEnd();
      draw();
      assert.ok(chat.prefix.includes(earlier));

      earlierCode.preview.text = "CURRENT PREVIEW";
      earlier.invalidate();
      afterBodies = () => chat.ensureRowsFromEnd(1_000, viewport.height);
      assert.doesNotMatch(draw(), /MEASURED PREVIEW/);
      assert.ok(chat.mountedRows.includes(earlier), "Scrolling during paint must reveal the held execution");
      const restored = draw();
      assert.match(restored, /CURRENT PREVIEW/);
      assert.doesNotMatch(restored, /MEASURED PREVIEW/);

      chat.followEnd();
      draw();
      assert.ok(chat.prefix.includes(earlier));
      manager.appendMessage({role: "toolResult", toolName: "exec", toolCallId: "earlier",
        timestamp: 6, content: [], isError: false});
      chat.ensureRowsFromEnd(1_000, viewport.height);
      const disputed = draw();
      assert.doesNotMatch(disputed, /CURRENT PREVIEW/);
      assert.match(disputed, /PREVIEW recent/);

      chat.followEnd();
      screen.requestRender();
      screen.renderNow();
      const stale = pressHeader("recent.txt");
      replay();
      mode.setToolsExpanded(true);
      screen.requestRender();
      screen.renderNow();
      stale();
      assert.match(draw(), /PREVIEW recent/, "A replacement does not inherit the earlier press");

      if (scenario === "flat") {
        // Only the second member of a two-Read group is in the native window.
        const neighbor = appendExec("neighbor");
        appendRead(32);
        replay();
        mode.setToolsExpanded(true);
        chat.addChild(filler);
        chat.followEnd();
        const height = draw().split("\n").length;
        chat.ensureRowsFromEnd(height + 1, 1);
        const shown = draw().split("\n");
        const member = shown.findIndex(line => line.includes("▾ Read saved-32.txt"));
        const previous = chat.prefix.find(row => Reflect.get(row, "toolCallId") === "neighbor");
        assert.ok(member >= 0 && previous && typeof previous !== "function");
        neighbor.traces.length = neighbor.calls.length = 0;
        previous.invalidate();
        click(shown.length, member);
        const regrouped = draw().split("\n");
        assert.ok(regrouped.some(line => line.includes("SAVED BODY 32")), "The old parent no longer owns this click");
        const current = regrouped.findIndex(line => line.includes("▾ Read saved-32.txt"));
        assert.ok(current >= 0);
        click(regrouped.length, current);
        assert.doesNotMatch(draw(), /SAVED BODY 32/);
      }

      return;
    }

    if (notices) {
      const screen = mode.renderer as PointerScreen;
      mode.renderSessionEntries([]);
      screen.start();
      assert.ok(input);
      notices.check(mode, manager, screen, input);
      return;
    }

    if (scenario === "wheel") {
      const screen = mode.renderer as PointerScreen;
      mode.renderSessionEntries([]);
      chat.clear();
      const passage = new Container(), lines = new Text(Array.from({length: 100}, (_, i) => "Passage " + i).join("\n"), 0, 0);
      passage.addChild(lines);
      chat.addChild(passage);
      screen.start();
      screen.setWheelScrollLines(1);
      screen.renderNow();
      const first = () => Number(stripTerminalSequences(screen.getScreenLines()[0]!).match(/Passage (\d+)/)?.[1]);
      const before = first();
      assert.ok(before > 3 && screen.isFollowingOutput && input);
      const tool = {toolName: "read", toolCallId: "reading", args: {path: "reading.txt"}};
      await mode.handleEvent({type: "tool_execution_start", ...tool});
      const up = "\x1b[<64;10;8M";
      input(up);
      assert.ok(!screen.isFollowingOutput, "The first wheel must leave follow mode before repaint");
      input(up);
      screen.renderNow();
      assert.equal(first(), before - 2, "Both wheels must move the passage while the tool is starting");
      const result = {content: [{type: "text", text: "Result"}]};
      await mode.handleEvent({type: "tool_execution_end", ...tool, isError: false, result});
      screen.renderNow();

      // Identical text, different input owner. Measuring for a hit is not a paint.
      const received: string[] = [];
      passage.clear();
      passage.addChild(new MouseRegion(lines, event => {
        if (event.type !== "wheel" && event.type !== "click") return undefined;
        received.push(event.type);
        return {handled: true};
      }));
      chat.invalidate();
      input(up);
      input(up);
      input("\x1b[<0;10;8M");
      input("\x1b[<0;10;8m");
      assert.deepEqual(received, [], "Scroll preparation must not give an unseen widget the next wheel or click");
      // Start a separate gesture: the previous press selected text at this cell.
      screen.resetTextSelection();
      screen.renderNow();
      assert.equal(first(), before - 4);
      input(up);
      chat.invalidate();
      input(up);
      input("\x1b[<0;10;8M");
      input("\x1b[<0;10;8m");
      assert.deepEqual(received, ["wheel", "wheel", "click"], "Invalidating the same widget must preserve its input");

      let broken = true, delivered = 0;
      const fail: NonNullable<Component["handleMouse"]> = () => {
        delivered++;
        throw new Error("Failed after delivery");
      };
      passage.clear();
      passage.addChild({
        render: width => lines.render(width), invalidate() {},
        get handleMouse() {
          if (broken) throw new Error("Cannot resolve receiver");
          return fail;
        },
      });
      screen.renderNow();
      const scroll = mode.transcriptScrollView, top = scroll.scrollTop;
      input(up);
      assert.equal(scroll.scrollTop, top - 1, "A failed lookup must leave the wheel to Pi");
      broken = false;
      chat.invalidate();
      screen.renderNow();
      input(up);
      assert.equal(delivered, 1);
      assert.equal(scroll.scrollTop, top - 1, "A failed delivery must not scroll a second time");

      const row = (index = 0) => chat.mountedRows.filter(child => child instanceof ToolExecutionComponent)[index] as unknown as CompactableTool;
      const position = (label: string) => screen.getScreenLines().findIndex(line => line.includes(label)) + 1;
      const read = async (id: string, path: string) => {
        const next = {...tool, toolCallId: id, args: {path}};
        await mode.handleEvent({type: "tool_execution_start", ...next});
        await mode.handleEvent({type: "tool_execution_end", ...next, isError: false, result});
      };
      const left = (y: number, end: "M" | "m") => input!("\x1b[<0;7;" + y + end);
      chat.clear();
      const prefix = new Text("one\ntwo\nthree\nfour\nfive\nsix\nseven\neight", 0, 0);
      chat.addChild(prefix);
      await read("next", "reading.txt");
      chat.addChild(lines);
      screen.renderNow();
      screen.scrollToTop();
      screen.renderNow();
      const y = position("reading.txt") - 4;
      assert.ok(y > 0 && !row().expanded);
      left(y, "M");
      prefix.setText("one\ntwo\nthree\nfour");
      screen.renderNow();
      assert.equal(position("reading.txt"), y);
      left(y, "m");
      assert.equal(row().expanded, false, "Finishing a selection must not open a tool that moved under it");
      left(y, "M");
      left(y, "m");
      assert.ok(row().expanded);
      screen.renderNow();
      assert.ok(row().compact());
      const index = chat.mountedRows.indexOf(row());
      const body = position("Result");
      assert.ok(body > y);
      chat.replaceMountedChild(index, row().compactedCopy());
      input(up);
      left(body, "M");
      left(body, "m");
      assert.equal(row().expanded, false, "An unchanged compacted result must respond to its first click");

      row().setExpanded(true);
      screen.renderNow();
      const resultY = position("Result");
      assert.ok(resultY > 0);
      chat.render(viewport.width - 9);
      assert.ok(row().compact());
      left(resultY, "M"); left(resultY, "m");
      assert.equal(row().expanded, false, "Storage width does not change the displayed fold command");

      for (const moves of [false, true]) {
        row().setExpanded(true);
        screen.resetTextSelection();
        screen.renderNow();
        const at = position("Result");
        assert.ok(at > 0);
        left(at, "M");
        prefix.setText(moves ? "one" : "new\ntwo\nthree\nfour");
        screen.renderNow();
        assert.equal(position("Result") !== at, moves);
        prefix.setText("one\ntwo\nthree\nfour");
        screen.renderNow();
        assert.equal(position("Result"), at);
        assert.ok(row().compact());
        left(at, "m");
        assert.equal(row().isCompacted?.(), moves, "Only a surviving document point can restore content");
        assert.equal(row().expanded, moves);
      }

      // A renderer can swap a passive result for a button while the tool is
      // compacted. The displayed fold command must not redispatch into it.
      for (const displayed of ["native fold", "inner button", "rebound region"]) {
        chat.clear();
        await read("swap-" + displayed, "swap.txt");
        const current = row();
        const definition = Reflect.get(current, "toolDefinition");
        let renders = 0, clicks = 0, replaced = false;
        Reflect.set(current, "toolDefinition", {...definition, renderResult: () => {
          renders++;
          const label = new Text("Button result", 0, 0);
          return replaced || displayed === "inner button" ? new MouseRegion(label, event => {
            if (event.type === "click") clicks++;
            return {handled: true};
          }) : label;
        }});
        current.setExpanded(true);
        if (displayed === "rebound region") {
          const result = Reflect.get(current, "contentBox").children.at(-1);
          assert.ok(result instanceof MouseRegion);
          Reflect.set(result, "onMouse", () => { clicks++; return {handled: true}; });
        }
        screen.requestRender();
        screen.renderNow();
        const at = position("Button result");
        assert.ok(at > 0 && current.compact());
        replaced = true;
        renders = 0;
        screen.resetTextSelection();
        left(at, "M"); left(at, "m");
        assert.equal(renders, 1, "Restore or fold, never both");
        assert.equal(clicks, 0);
        assert.ok(!current.isCompacted?.());
        assert.equal(current.expanded, displayed !== "native fold", "Only a displayed native fold transfers");
      }

      for (const timing of ["before", "after", "unchanged", "in place", "separate mount"] as const) {
        chat.clear();
        await read("first-" + timing, "first.txt");
        chat.addChild(new Text("separate", 0, 0));
        await read("later-" + timing, "later.txt");
        row().setExpanded(true);
        chat.addChild(lines);
        screen.renderNow();
        screen.scrollToTop();
        screen.renderNow();
        assert.ok(row().compact() && chat.mountedRows[0] === row());
        screen.renderNow();
        const later = position("later.txt"), first = position("first.txt");
        assert.ok(later > first && first > 0 && !row(1).expanded);
        if (timing === "separate mount") {
          left(first, "M");
          const copy = row().compactedCopy();
          chat.addChild(copy);
          chat.removeChild(copy);
          chat.replaceMountedChild(0, copy);
          left(first, "m");
          assert.ok(copy.expanded, "A separate mount cannot take a header click");
          continue;
        }
        if (timing === "after") left(later, "M");
        if (timing !== "in place") chat.replaceMountedChild(0, row().compactedCopy());
        if (timing === "unchanged") {
          input(up);
          left(first, "M");
          left(first, "m");
          assert.equal(row().expanded, false, "A copied first header must respond immediately after a wheel");
          continue;
        }
        row().setExpanded(false);
        if (timing !== "after") left(later, "M");
        else screen.renderNow();
        left(later, "m");
        assert.equal(row(1).expanded, true, "The displayed header still owns the click after a preceding fold");
        screen.renderNow();
        assert.ok(position("later.txt") > 0 && position("later.txt") < later);
      }

      // Count native changes independently of the final value. Two requests
      // to open an already-open row must not call a renderer a second time.
      chat.clear();
      const setter = ToolExecutionComponent.prototype.setExpanded;
      const calls: boolean[] = [];
      ToolExecutionComponent.prototype.setExpanded = function (value) {
        calls.push(value);
        return setter.call(this, value);
      };
      try {
        await read("command", "command.txt");
        chat.addChild(lines);
        screen.renderNow();
        screen.scrollToTop();
        screen.renderNow();
        const at = position("command.txt");
        assert.ok(at > 0 && !row().expanded);
        calls.length = 0;
        const click = () => { left(at, "M"); left(at, "m"); };
        click();
        click();
        assert.deepEqual(calls, [true]);
        screen.renderNow();
        assert.equal(position("command.txt"), at);
        click();
        assert.deepEqual(calls, [true, false]);
        screen.renderNow();
        mode.setToolsExpanded(true);
        calls.length = 0;
        click();
        assert.deepEqual(calls, []);
        assert.ok(row().expanded);
        screen.renderNow();
        left(at, "M");
        mode.setToolsExpanded(false);
        calls.length = 0;
        left(at, "m");
        assert.deepEqual(calls, []);
        assert.ok(!row().expanded);
      } finally {
        ToolExecutionComponent.prototype.setExpanded = setter;
      }

      for (const duringPress of [false, true]) {
        chat.clear();
        const paintedLabel = new Text("Painted", 0, 0);
        const actions: string[] = [];
        const overlap = () => {
          const write = terminal.write;
          let entered = false;
          terminal.write = data => {
            write(data);
            if (!entered) { entered = true; screen.renderNow(); }
          };
          paintedLabel.setText("Painted again");
          try { screen.renderNow(); } finally { terminal.write = write; }
          assert.ok(entered);
        };
        chat.addChild(new MouseRegion(paintedLabel, event => {
          actions.push(event.type);
          if (duringPress && actions.length === 1) overlap();
          return {handled: true};
        }));
        screen.renderNow();
        const at = position("Painted");
        assert.ok(at);
        left(at, "M");
        if (!duringPress) overlap();
        left(at, "m");
        writes = [];
        screen.renderNow();
        assert.ok(stripTerminalSequences(writes.join("")).includes("Painted again"),
          "Recovery writes the content even if Pi remembers the same lines");
        writes = undefined;
        assert.equal(position("Painted again"), at);
        left(at, "M"); left(at, "m");
        assert.deepEqual(actions, ["press", "release", "press", "release", "click"],
          "Overlapping draws revoke activation but preserve release and recover on repaint");
      }

      checkGestures(chat, screen, input);
      checkComposition(chat, screen, input, new AssistantMessageComponent(readRequest(72)));

      chat.clear();
      const events: string[] = [];
      const widget = (name: string) => new MouseRegion(new Text("List item", 0, 0), event => {
        if (event.type === "wheel" || event.type === "move" || event.type === "press" || event.type === "click") {
          events.push(name + ":" + event.type + ":" + event.y);
          return {handled: true};
        }
        return undefined;
      });
      list.addChild(widget("A"));
      const pending = {toolName: "innerlist", toolCallId: "list", args: {}};
      const update = (text: string) => mode.handleEvent({type: "tool_execution_update", ...pending,
        partialResult: {content: [{type: "text", text}]}});
      await mode.handleEvent({type: "tool_execution_start", ...pending});
      await update("first");
      row().setExpanded(true);
      screen.renderNow();
      const item = screen.getScreenLines().findIndex(line => line.includes("List item")) + 1;
      assert.ok(item > 0);
      const point = (button: number) => input!("\x1b[<" + button + ";7;" + item + "M");
      point(64);
      await update("second");
      point(64);
      point(35);
      list.clear();
      list.addChild(widget("B"));
      await update("third");
      point(64);
      point(35);
      assert.deepEqual(events, ["A:wheel:0", "A:wheel:0", "A:move:0"]);
      screen.renderNow();
      point(64);
      assert.equal(events.at(-1), "B:wheel:0");

      // The tool renders again, but Pi can reuse the result inside its shell.
      events.length = 0;
      list.render(70);
      screen.requestRender();
      screen.renderNow();
      point(64);
      assert.deepEqual(events, ["B:wheel:0"]);

      // A split after paint invalidates the widget’s displayed parent.
      const separator = readRequest(70), other = readRequest(71);
      const follower = new AssistantMessageComponent(other);
      const bridge = new AssistantMessageComponent(separator);
      chat.addChild(bridge);
      chat.addChild(follower);
      await read("widget-peer", "peer.txt");
      screen.renderNow();
      const clickItem = () => {
        const line = position("List item");
        assert.ok(line > 0);
        left(line, "M"); left(line, "m");
      };
      events.length = 0;
      clickItem();
      assert.deepEqual(events.splice(0), ["B:press:0", "B:click:0"]);
      separator.content.push({type: "text", text: "New barrier"});
      bridge.updateContent(separator, false);
      clickItem();
      assert.deepEqual(events, []);
      separator.content.pop();
      bridge.updateContent(separator, false);
      screen.renderNow();
      clickItem();
      assert.deepEqual(events, ["B:press:0", "B:click:0"]);

      let nativeWidth = 0;
      for (const timing of ["before", "during", "separate mount"]) {
        replay();
        mode.transcriptScrollView.scrollToEnd();
        screen.renderNow();
        const label = position("Thinking...");
        const replyIndex = chat.mountedRows.findLastIndex(row => row instanceof AssistantMessageComponent);
        const reply = chat.mountedRows[replyIndex] as CompactableReply;
        assert.ok(label > 0);
        nativeWidth = Reflect.get(reply, "lastRendered").width;
        if (timing !== "before") {
          left(label, "M");
          chat.render(viewport.width - 9);
        }
        assert.ok(reply.compact());
        const copy = reply.compactedCopy();
        if (timing === "separate mount") {
          chat.addChild(copy);
          chat.removeChild(copy);
        }
        chat.replaceMountedChild(replyIndex, copy);
        if (timing === "before") {
          screen.requestRender();
          screen.renderNow();
          left(label, "M");
        }
        left(label, "m");
        if (timing === "separate mount") {
          assert.ok(copy.isCompacted(), "Mounting the copy separately breaks its claim to the original press");
          continue;
        }
        screen.renderNow();
        assert.ok(!copy.isCompacted() && position("Saved reasoning") > 0, "A compacted reply restores on the first click");
      }

      chat.clear();
      const cold = new AssistantMessageComponent(savedReply, true) as CompactableReply;
      Reflect.get(cold, "renderLive").call(cold, nativeWidth);
      assert.ok(cold.compact());
      chat.addChild(cold);
      screen.requestRender();
      screen.renderNow();
      const coldLabel = position("Thinking...");
      assert.ok(coldLabel && cold.isCompacted());
      left(coldLabel, "M"); left(coldLabel, "m");
      screen.renderNow();
      assert.ok(!cold.isCompacted() && position("Thinking..."), "An unobserved reply restores without clicking new controls");
      screen.resetTextSelection(); // Start a new click, not Pi’s word selection.
      left(position("Thinking..."), "M"); left(position("Thinking..."), "m");
      screen.renderNow();
      assert.ok(position("Saved reasoning"), "A fresh click operates the newly displayed control");

      for (let i = 0; i < 80; i++) manager.appendMessage({role: "user", timestamp: 5, content: "Question " + i});
      replay();
      let wheels = 0;
      chat.addChild(new MouseRegion(new Text("Scroll here", 0, 0), event => {
        if (event.type === "wheel") {
          wheels++;
          return {handled: true};
        }
        return undefined;
      }));
      mode.transcriptScrollView.scrollToEnd();
      screen.renderNow();
      const where = position("Scroll here");
      assert.ok(where > 0);
      const over = "\x1b[<64;7;" + where + "M";
      input(over);
      chat.ensureRowsFromEnd(viewport.height, viewport.height);
      input(over);
      assert.equal(wheels, 2, "Repacking older messages must not retire the displayed widget");
      return;
    }

    if (scenario === "demand") {
      // Grow only the prefix. Ask Pi for the same end of the document and
      // compare both the lines and the click with a fully loaded replay.
      let previous: string[] | undefined, completionChecks: number | undefined;
      for (const size of [64, 192]) {
        for (let i = size === 64 ? 0 : 64; i < size; i++) {
          const suffix = i % 64;
          manager.appendMessage({role: "user", timestamp: 6, content: "Question " + suffix});
          appendRead(1000 + suffix, "separate-" + i);
        }
        const sample = async (complete: boolean) => {
          replay();
          if (complete) {
            // Pi measures every newly materialized row here. The active
            // path must not be re-read once per row in that one operation.
            const leaf = manager.getLeafId;
            let visits = 0;
            manager.getLeafId = () => { visits++; return leaf.call(manager); };
            try { chat.completeNow(); }
            finally { manager.getLeafId = leaf; }
            completionChecks ??= visits;
            assert.equal(visits, completionChecks, "An extra prefix must not add full branch checks");
          }
          const tail = (lines: string[]) => lines.slice(-viewport.height);
          const lines = draw().split("\n");
          const initial = tail(lines);
          assert.deepEqual(tail(draw().split("\n")), initial);
          if (!complete) assert.ok(chat.isHoldingBack);
          const index = lines.findLastIndex(line => line.includes("saved-1063.txt"));
          assert.ok(index >= lines.length - viewport.height && index >= 0);
          click(lines.length, index);
          const opened = tail(draw().split("\n"));
          assert.ok(opened.some(line => line.includes("SAVED BODY 1063")));
          await mode.handleEvent({type: "message_start", message: {role: "user", content: "Next question", timestamp: 7}});
          const updated = tail(draw().split("\n"));
          assert.ok(updated.some(line => line.includes("Next question")));
          return {initial, opened, updated};
        };
        const windowed = await sample(false);
        assert.deepEqual(windowed, await sample(true));
        if (previous) assert.deepEqual(windowed.initial, previous);
        previous = windowed.initial;
      }

      replay();
      draw();
      assert.ok(chat.isHoldingBack);
      const earlier = chat.prefix.find(row => row instanceof AssistantMessageComponent);
      const recent = chat.mountedRows.find(row => row instanceof AssistantMessageComponent);
      assert.ok(earlier instanceof AssistantMessageComponent && recent instanceof AssistantMessageComponent);
      const watch = (reply: AssistantMessageComponent) => {
        const original = Object.getOwnPropertyDescriptor(reply, "lastMessage");
        assert.ok(original && "value" in original && Reflect.get(reply, "hasToolCalls"));
        let reads = 0;
        Object.defineProperty(reply, "lastMessage", {
          configurable: true, get() { reads++; return original.value; }, set(value) { original.value = value; },
        });
        return {reads: () => reads, restore: () => Object.defineProperty(reply, "lastMessage", original)};
      };
      const prefix = watch(earlier), mounted = watch(recent);
      try {
        draw();
        assert.equal(prefix.reads(), 0, "A draw must not poll completed replies before the mounted rows");
        assert.equal(mounted.reads(), 0, "A draw must not poll mounted completed replies either");
        earlier.invalidate();
        const notified = prefix.reads();
        draw();
        assert.ok(prefix.reads() > notified, "Invalidating a reply outside the window must reach the next draw");
        const settled = prefix.reads();
        draw();
        assert.equal(prefix.reads(), settled);

        // Open the first group. Each merge outside the mounted rows
        // passes its open state to the next group, leaving the fourth folded.
        const replies = chat.prefix.filter(row => row instanceof AssistantMessageComponent);
        const first = chat.prefix.find(row => row instanceof ToolExecutionComponent);
        assert.ok(first instanceof ToolExecutionComponent);
        const split = (index: number) => {
          const reply = readRequest(index);
          reply.content.unshift({type: "text", text: "Separate reads"});
          replies[index]!.updateContent(reply, false);
        };
        split(8); split(16); split(24);
        draw();
        first.setExpanded(true);
        replies[8]!.updateContent(readRequest(8), false);
        draw();
        split(8);
        draw();
        assert.ok(chat.isHoldingBack && chat.prefix.includes(replies[8]!));

        // A failed final update can leave the old no-tool flag in place.
        // Pi finishes the pending streaming build on render, without another update.
        const recovering = replies[16]!;
        recovering.updateContent(savedReply, false);
        recovering.updateContent(savedReply, true);
        const final = readRequest(16);
        const failure = new Error("interrupted final reply");
        final.content.push({type: "text", get text(): string { throw failure; }});
        assert.throws(() => recovering.updateContent(final, false), failure);
        final.content.pop();
        draw();
        assert.equal(Reflect.get(recovering, "hasToolCalls"), false);
        recovering.render(viewport.width);
        assert.equal(Reflect.get(recovering, "hasToolCalls"), true);
        // Pi can compact the newly built body before the next boundary check.
        assert.ok((recovering as CompactableReply).compact());
        draw();
        split(16);
        draw();
        assert.ok(chat.isHoldingBack && chat.prefix.includes(recovering));

        chat.completeNow();
        const before = prefix.reads();
        const restored = draw();
        assert.equal(prefix.reads(), before, "Loading the whole chat must not resume polling completed replies");
        assert.match(restored, /saved-8\.txt/);
        assert.match(restored, /saved-16\.txt/);
        assert.doesNotMatch(restored, /saved-24\.txt/);
      } finally { prefix.restore(); mounted.restore(); }
      return;
    }

    if (scenario === "reused") {
      replay();
      chat.completeNow();
      const rows = draw().split("\n");
      const first = rows.findIndex(row => row.includes("saved-1.txt"));
      assert.ok(first >= 0 && click(rows.length, first)?.handled);
      const before = draw();
      assert.match(before, /▾ Read saved-1\.txt/);
      assert.match(before, /▸ Read saved-2\.txt/);
      assert.equal(relocateTools(before).length, 1);
      assert.equal(draw(), before, "The copy must retain the earlier occurrence, not the last turn with the same ID");
      return;
    }

    const runner = session.extensionRunner!;
    const ctx = runner.createCommandContext(), control = runner.getCommand("transcript-ui");
    assert.ok(control, "The loaded package must register /transcript-ui");
    const openTools = async () => {
      const opened = control.handler("tools", ctx);
      await new Promise<void>(resolve => setImmediate(resolve));
      const navigator = mode.ui.getFocusedComponent();
      assert.ok(navigator?.handleInput, "Tool navigation must open on the saved " + initial + " transcript");
      const navigation = () => stripTerminalSequences(navigator.render(viewport.width).join("\n"));
      assert.match(navigation(), /Tool navigation/);
      return { opened, navigation, navigator: {handleInput: navigator.handleInput.bind(navigator)} };
    };

    if (initial === "fullscreen") {
      if (scenario === "fullscreen") detail("Saved detail");
      for (let i = 0; i < (scenario === "reading" ? 200 : 80); i++) {
        const question = "Question " + i;
        manager.appendMessage({role: "user", timestamp: 5,
          content: scenario === "reading" ? (question + " ").padEnd(99, "x") : question});
        const answer = {type: "text" as const, text: "Answer " + i};
        const thinking = {type: "thinking" as const, thinking: "First\n\nSecond\n\nThird\n\nFourth"};
        const content = scenario !== "reading" ? [answer] : i % 23 === 7 ? []
          : i % 9 === 0 ? [{type: "text" as const, text: "Before"}, thinking, answer] : [answer];
        manager.appendMessage({...savedReply, content});
      }
      appendRead(32);
      if (scenario === "reading") {
        let created = 0;
        const defer = chat.addDeferredChild;
        const counted = new WeakMap<() => Component, () => Component>();
        chat.addDeferredChild = create => {
          if (!counted.has(create)) counted.set(create, () => { created++; return create(); });
          defer.call(chat, counted.get(create)!);
        };
        try { replay(); }
        finally { chat.addDeferredChild = defer; }
        await checkReading(mode, () => created, async name => {
          const select = ctx.ui.select;
          ctx.ui.select = async (_, options) => {
            const choice = options.find(option => option.startsWith("Profile:") || option === "Use " + name);
            assert.ok(choice);
            return choice;
          };
          try { await control.handler("settings", ctx); }
          finally { ctx.ui.select = select; }
        });
        return;
      }
      replay();
      const tail = draw().split("\n");
      assert.deepEqual(draw().split("\n"), tail, "Redrawing before a click must preserve the window");
      const header = tail.findIndex(line => line.includes("saved-32.txt"));
      assert.ok(header >= 0, "Offscreen messages must separate the later read from the earlier group");
      assert.ok(chat.isHoldingBack, "The first draw loaded the entire message history");
      click(tail.length, header);
      const latest = draw();
      assert.match(latest, /SAVED BODY 32/, "The first click after loading a window must reach the painted tool");
      assert.doesNotMatch(latest, /Question 0\b/);
      assert.ok(chat.isHoldingBack, "The next draw completed the window");

      // Pi can relocate idle replies before a new message pushes them above the window.
      for (const [index, child] of chat.mountedRows.entries()) {
        if (!(child instanceof AssistantMessageComponent)) continue;
        const reply = child as CompactableReply;
        if (reply.compact()) chat.replaceMountedChild(index, reply.compactedCopy());
      }
      await mode.handleEvent({type: "message_start", message: {role: "user", content: "More\n".repeat(10), timestamp: 6}});
      const shifted = draw().split("\n");
      const moved = shifted.findIndex(line => line.includes("saved-32.txt"));
      assert.ok(moved >= 0);
      click(shifted.length, moved);
      assert.doesNotMatch(draw(), /SAVED BODY 32/, "The first click after trimming relocated replies must still reach the tool");

      chat.ensureRowsFromEnd(120, viewport.height);
      const earlier = draw();
      const questions = (text: string) => text.match(/Question \d+/g) ?? [];
      const seen = new Set(questions(latest));
      assert.ok(questions(earlier).some(question => !seen.has(question)), "Scrolling must reveal earlier questions");

      const { opened, navigation, navigator } = await openTools();
      try {
        assert.match(navigation(), group);
        assert.match(navigation(), /saved-32\.txt/);
      } finally {
        navigator.handleInput("\x1b");
        await opened;
      }
      assert.ok(chat.isHoldingBack);
      await mode.handleEvent({type: "entry_appended", entry: manager.getEntry(detail("Late detail"))});
      assert.ok(chat.isHoldingBack, "Linking to an earlier checkpoint must not load the whole transcript");
      chat.completeNow();
      const all = draw();
      assert.match(all, group);
      assert.match(all, /Question 0\b/);
      assert.match(all, /Answer 79/);
      const detailLabels = /(?:Standalone|Saved|Late) detail/g;
      assert.equal(all.match(detailLabels), null);

      const lines = all.split("\n");
      const heading = lines.findIndex(line => line.includes("Compacted from 42,123 tokens"));
      assert.ok(heading >= 0);
      click(lines.length, heading);
      const expanded = draw();
      assert.deepEqual(expanded.match(detailLabels), ["Saved detail", "Late detail"]);
      click(expanded.split("\n").length, heading);
      manager.branch(replyId);
    }
    replay();
    const first = draw();
    assert.match(first, group, "Saved calls must group even when the run is longer than the viewport");
    assert.match(first, /▸ Compacted from 42,123 tokens/);
    assert.ok(!first.includes("SAVED BODY"));

    const { opened, navigation, navigator } = await openTools();
    try {
      assert.match(navigation(), /1\/1\b/);
      navigator.handleInput("\r");
      assert.match(navigation(), /1\/33\b/);
      const members = draw();
      assert.ok(members.includes("saved-0.txt") && members.includes("saved-31.txt"));
      assert.ok(!members.includes("SAVED BODY"), "Opening a group must not open its members");
      navigator.handleInput("\x1b[B");
      navigator.handleInput("\r");
      const selected = draw();
      assert.deepEqual(selected.match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);

      const moved = relocateTools(selected);
      assert.equal(moved.length, 1);
      const { original, copy } = moved[0]!;
      assert.match(navigation(), /2\/33\b/, "The navigator must stay on the relocated member");
      assert.equal(draw(), selected, "The copy must keep the configured output gap");
      navigator.handleInput("\r");
      assert.ok(!draw().includes("SAVED BODY"));
      assert.equal(copy.expanded, false);
      assert.equal(original.expanded, true);
      navigator.handleInput("\r");
      assert.equal(draw(), selected, "Rebuilding the native body must keep the configured output gap");

      navigator.handleInput("\x1b[A");
      navigator.handleInput("\r");
      const folded = draw();
      assert.ok(!folded.includes("saved-0.txt"));
      assert.equal(relocateTools().length, 1);
      assert.match(navigation(), /1\/1\b/, "Moving just the open member must not unfold its group");
      assert.equal(relocateTools().length, 1);
      assert.equal(draw(), folded, "The first paint must classify the copy before transferring the group fold");
      assert.equal(relocateTools().length, 1);
      navigator.handleInput("\r");
      assert.equal(draw(), selected);

      mode.setToolsExpanded(true);
      assert.match(draw(), /SAVED BODY 31/);
      chat.completeNow();
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32);
      navigator.handleInput("\r");
      assert.ok(!draw().includes("saved-0.txt"));

      assert.equal(relocateTools().length, 32);
      assert.match(navigation(), /1\/1\b/, "Relocation must not open a folded group");
      assert.ok(!draw().includes("SAVED BODY"));
      navigator.handleInput("\r");
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32);
      mode.setToolsExpanded(false);
      assert.ok(!draw().includes("SAVED BODY"));

      for (const row of chat.mountedRows) if (row instanceof ToolExecutionComponent) row.setExpanded(true);
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32);
      navigator.handleInput("\r");
      assert.ok(!draw().includes("saved-0.txt"));
      assert.equal(relocateTools().length, 32);
      navigator.handleInput("\x0f");
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32, "Bulk expansion before repaint must open the relocated group");
      mode.setToolsExpanded(false);
      assert.ok(!draw().includes("SAVED BODY"));
      navigator.handleInput("\x1b[B");
      navigator.handleInput("\r");
      assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);
    } finally {
      navigator.handleInput("\x1b");
      await opened;
    }

    if (initial === "regular") assert.ok(mode.switchTuiMode("fullscreen", false, false));
    chat.followEnd();
    chat.ensureRowsFromEnd(40, viewport.height);
    const scrolled = draw();
    assert.match(scrolled, group);
    assert.deepEqual(scrolled.match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);
    // Pi routes the release and synthetic click to the component that handled the press.
    const screen = mode.renderer as { start(): void; renderNow(): void; getScreenLines(): string[] };
    terminalRows = 80;
    screen.start();
    screen.renderNow();
    const lines = () => screen.getScreenLines().map(line => stripTerminalSequences(line));
    const header = (pattern: RegExp) => {
      const y = lines().findIndex(line => pattern.test(line));
      assert.ok(y >= 0, "Expected a visible header: " + pattern);
      return y;
    };
    const press = (y: number) => {
      assert.ok(input);
      const sgr = "\x1b[<0;6;" + (y + 1);
      input(sgr + "M");
      return () => { input!(sgr + "m"); screen.renderNow(); };
    };

    const firstFrame = lines();
    screen.renderNow();
    assert.deepEqual(lines(), firstFrame);
    const firstHeader = /saved-0\.txt/;
    const inPlace = chat.mountedRows.find(row => row instanceof ToolExecutionComponent) as unknown as CompactableTool;
    assert.ok(inPlace.compact());
    press(header(/SAVED BODY 0\b/))();
    assert.equal(inPlace.expanded, false, "The compacted result must still handle its native click");
    press(header(firstHeader))();
    assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);

    const release = press(header(firstHeader));
    const moved = relocateTools();
    assert.equal(moved.length, 1);
    screen.renderNow();
    release();
    assert.equal(moved[0]!.copy.expanded, false, "Finish the click on the mounted tool");
    assert.equal(moved[0]!.original.expanded, true);
    assert.ok(!draw().includes("SAVED BODY"));

    press(header(firstHeader))();
    assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);
    const groupLine = header(group);
    const foldBeforeMove = initial === "fullscreen" ? press(groupLine) : undefined;
    assert.equal(relocateTools().length, 1);
    const fold = foldBeforeMove ?? press(groupLine);
    screen.renderNow();
    fold();
    assert.doesNotMatch(draw(), firstHeader);
    press(header(group))();
    assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);

    mode.setToolsExpanded(true);
    const tools = () => chat.mountedRows.filter(row => row instanceof ToolExecutionComponent);
    for (const tool of tools().slice(2)) tool.setExpanded(false);
    screen.renderNow();
    const y = header(/saved-1\.txt/);
    assert.equal(relocateTools().length, 2);
    mode.setToolsExpanded(false);
    const close = press(y);
    screen.renderNow();
    assert.match(lines()[y]!, /saved-\d+\.txt/);
    assert.notEqual(header(/saved-1\.txt/), y);
    close();
    assert.ok(!draw().includes("SAVED BODY"), "Do not undo bulk close or open the new occupant");

    mode.setToolsExpanded(true);
    const expanded = draw();
    assert.ok(expanded.includes(checkpoint));
    assert.ok(expanded.includes("SAVED BODY 31"));
    checkGap(expanded, "Saved prose before thinking", "Thinking...");
    const replyIndex = chat.mountedRows.findLastIndex(row => row instanceof AssistantMessageComponent);
    assert.ok(replyIndex >= 0);
    const reply = chat.mountedRows[replyIndex] as CompactableReply;
    assert.ok(reply.compact());
    const copy = reply.compactedCopy();
    chat.replaceMountedChild(replyIndex, copy);

    // Exercise both orders: a click just before the requested frame, or just after it.
    const shown = initial === "fullscreen" ? expanded : draw();
    const { height, label } = checkGap(shown, "Saved prose before thinking", "Thinking...");
    assert.notEqual(click(height, label - 1)?.handled, true);
    assert.ok(copy.isCompacted(), "The added row is not a control");
    assert.equal(click(height, label)?.handled, true);
    assert.ok(!copy.isCompacted());
    checkGap(draw(), "Saved prose before thinking", "Saved reasoning");

    const live = new AssistantMessageComponent(undefined, false);
    chat.addChild(live);
    live.updateContent({ ...savedReply, content: [
      { type: "text", text: "Live prose before thinking" }, { type: "thinking", thinking: "Live reasoning" },
    ] }, true);
    checkGap(draw(), "Live prose before thinking", "Live reasoning");

    for (const id of ["live-a", "live-b"]) {
      const tool = { toolName: "read", toolCallId: id, args: { path: id + ".txt" } };
      await mode.handleEvent({ type: "tool_execution_start", ...tool });
      await mode.handleEvent({ type: "tool_execution_end", ...tool, isError: false,
        result: { content: [{ type: "text", text: "LIVE BODY " + id }] } });
    }
    const liveGroup = /Read (?:2 files|\(2 calls)/;
    assert.match(draw(), liveGroup);
    assert.ok(draw().includes("LIVE BODY live-b"));

    if (initial === "fullscreen") {
      const choices = ["Summary details", "Command display width: 120", "Back", "Save"];
      ctx.ui.select = async () => choices.shift();
      ctx.ui.input = async () => "121";
      await control.handler("settings", ctx);
      assert.deepEqual(choices, []);
      assert.match(draw(), liveGroup);
      // The saved group header can still be above the window after settings are applied.
      chat.completeNow();
      assert.match(draw(), group);
    }

    assert.ok(mode.switchTuiMode("regular", false, false));
    const switched = draw();
    assert.match(switched, group);
    assert.match(switched, liveGroup);
    assert.ok(switched.includes(checkpoint));
    checkGap(switched, "Live prose before thinking", "Live reasoning");

    assert.ok(mode.switchTuiMode("fullscreen", false, false));
    replay();
    assert.match(draw(), /SAVED BODY 31/);
    // The expanded run extends above the window. Read the entire restored document.
    chat.completeNow();
    const restored = draw();
    assert.match(restored, group);
    assert.doesNotMatch(restored, liveGroup);
    assert.match(restored, /Compacted from 42,123 tokens/);
    assert.ok(restored.includes(checkpoint));
    checkGap(restored, "Saved prose before thinking", "Thinking...");

    await session.reload({ beforeSessionStart() {
      replay();
      // Pi can paint the restored chat while session_start handlers are waiting on I/O.
      assert.match(draw(), /SAVED BODY 31/);
      assert.ok(chat.isHoldingBack, "Reload prepared the full document before attachment");
      if (initial === "regular") chat.addDeferredChild = peerDefer;
    } });
    assert.match(draw(), /SAVED BODY 31/);
    if (initial === "fullscreen") assert.ok(chat.isHoldingBack, "Attachment pinned the restored window");
    else assert.equal(chat.addDeferredChild, peerDefer, "Attachment replaced a newer host hook");
    chat.completeNow();
    assert.equal(draw(), restored);

    // Interactive quit prints through the host before it emits session_shutdown.
    mode.isShuttingDown = true;
    writes = [];
    mode.stop("transcript");
    const printed = stripTerminalSequences(writes.join(""));
    assert.match(printed, group);
    assert.ok(printed.includes("SAVED BODY 0") && printed.includes("SAVED BODY 31"));
  } finally {
    try { if (mode.isInitialized) mode.stop(); }
    finally { await owner.dispose(); }
  }
  assert.equal(chat.addDeferredChild, initial === "regular" ? peerDefer : nativeDefer);
}

export default function fixture(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    const output = process.env.PI_TRANSCRIPT_UI_RUNTIME_REPORT;
    assert.ok(output, "Missing runtime fixture output path");

    const render = Markdown.prototype.render;
    Markdown.prototype.render = function (width) {
      const lines = render.call(this, width);
      return lines.some(line => stripTerminalSequences(line).includes("prose before thinking")) ?
        [...lines, "MARKDOWN DECORATION"] : lines;
    };
    try {
      await checkWindowing(join(ctx.cwd, "fullscreen"), "fullscreen");
      await checkWindowing(join(ctx.cwd, "regular"), "regular");
      Markdown.prototype.render = render;
      await checkWindowing(join(ctx.cwd, "reused"), "reused");
      await checkWindowing(join(ctx.cwd, "wheel"), "wheel");
      await checkWindowing(join(ctx.cwd, "notices"), "notices");
      await checkWindowing(join(ctx.cwd, "demand"), "demand");
      for (const layout of ["flat", "items"] as const) await checkWindowing(join(ctx.cwd, layout), layout);
      await checkWindowing(join(ctx.cwd, "reading"), "reading");
      writeFileSync(output, JSON.stringify({ ok: true, version: VERSION, executed: 0 }));
    } catch (error) {
      writeFileSync(output, JSON.stringify({ ok: false, version: VERSION, error: String(error),
        stack: error instanceof Error ? error.stack : undefined }));
    } finally { Markdown.prototype.render = render; ctx.shutdown(); }
  });
}
