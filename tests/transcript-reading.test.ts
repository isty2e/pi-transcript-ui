import { Container, ScrollView, Spacer } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { capturePassage, locatePassage, observePassageLayout } from "../src/transcript/passage.js";
import { observeReading } from "../src/transcript/reading.js";
import { resolveAppearance } from "../src/transcript-appearance.js";

function reader() {
  const document = new Container(), chat = new Container(), earlier = new Spacer(10);
  const message = (text: string) => ({ render: () => [text], invalidate() {}, setExpanded() {} });
  const passage = message("same");
  chat.addChild(message("same"));
  chat.addChild(earlier);
  chat.addChild(passage);
  chat.addChild(new Spacer(3));
  document.addChild(new Spacer(1));
  document.addChild(chat);

  const view = new ScrollView(document, { follow: "end", primary: true });
  const draw = (height = 5, width = 80) => view.updateLayout(document.render(width).length, height, () => {});
  const resize = (n: number) => { chat.children[1] = new Spacer(n); };
  const renderer = { mode: "fullscreen", terminal: { rows: 6, columns: 80 }, getPrimaryScrollView: () => view, activeSearch: false };
  const mode = {
    renderer, chatContainer: chat, documentContainer: document, transcriptScrollView: view,
    toolOutputExpanded: false,
    setToolsExpanded(expanded: boolean) {
      this.toolOutputExpanded = expanded;
      resize(expanded ? 26 : 10);
      draw();
    },
    switchTuiMode(target: string) { this.renderer = { ...renderer, mode: target }; return true; },
  };
  const reading = observeReading(mode, error => { throw error; })!;
  draw();
  view.scrollTo(10);
  const apply = (n: number) => reading.apply(resolveAppearance(), resolveAppearance(), () => resize(n));
  return { mode, chat, view, apply, draw, reading, passage };
}

it("keeps the desired row through clamping, menu closure and output arriving below the passage", () => {
  const { view, chat, apply, draw } = reader();
  apply(4);
  draw(4);
  expect(view.scrollTop).toBe(4);
  draw(7);
  expect(view.scrollTop).toBe(3);
  expect(view.isFollowingEnd).toBe(false);

  chat.addChild(new Spacer(20));
  draw(7);
  expect(view.scrollTop).toBe(3);
  apply(10);
  draw();
  expect(view.scrollTop).toBe(10);
});

it("keeps the first nonblank row without repainting children to find it", () => {
  const { view, chat, passage, apply, draw } = reader();
  let padding = 1, paints = 0;
  passage.render = () => {
    paints++;
    return [...Array<string>(padding).fill("  "), "same"];
  };
  chat.addChild(new Spacer(20));
  draw();
  view.scrollTo(12);
  apply(18);
  padding = 0;
  draw();
  expect(view.scrollTop).toBe(19);
  expect(paints).toBe(2);
});

it("corrects a synchronous bulk paint and yields to navigation before the next layout", () => {
  const { mode, view, apply, draw } = reader();
  mode.setToolsExpanded(true);
  expect(view.scrollTop).toBe(26);
  view.scrollBy(-3);
  draw();
  expect(view.scrollTop).toBe(23);
  apply(10);
  view.scrollToEnd();
  draw();
  expect(view.isFollowingEnd).toBe(true);
  expect(view.scrollTop).toBe(11);
});

it.each(["before", "during", "after"])("keeps the original passage when applying %s a round trip", when => {
  const { mode, view, draw, apply } = reader();
  if (when === "before") { apply(18); draw(); }
  mode.switchTuiMode("regular");
  if (when === "during") apply(18);
  mode.documentContainer.render(81);
  mode.switchTuiMode("fullscreen");
  draw();
  if (when === "after") { apply(18); draw(); }
  expect(view.scrollTop).toBe(18);
  expect(view.isFollowingEnd).toBe(false);
});

it("leaves native positioning alone after replacement, ambiguity, search or retirement", () => {
  for (const reason of ["replace", "duplicateBefore", "duplicateAfter", "search", "reset", "retire"]) {
    const { mode, chat, view, apply, draw, reading, passage } = reader();
    if (reason === "duplicateBefore") {
      chat.children[0] = passage;
      draw();
    }
    apply(18);
    if (reason === "replace") chat.children[2] = { ...passage };
    if (reason === "duplicateBefore") chat.children[0] = { ...passage };
    if (reason === "duplicateAfter") chat.addChild(passage);
    if (reason === "search") mode.renderer.activeSearch = true;
    if (reason === "reset") reading.reset();
    if (reason === "retire") {
      const later = () => view.scrollTo(1);
      const render = mode.documentContainer.render.bind(mode.documentContainer);
      view.scrollToEnd = later;
      mode.documentContainer.render = width => [...render(width), "later extension"];
      reading.dispose();
      expect(view.scrollToEnd).toBe(later);
      expect(mode.documentContainer.render(80).at(-1)).toBe("later extension");
    }
    draw();
    expect(view.scrollTop, reason).toBe(10);
  }
});

it("keeps the same content row through silent height changes above it, including zero-height slots", () => {
  const {view, chat, draw, reading} = reader();
  let height = 0, paints = 0;
  const body = {render() { paints++; return Array<string>(height).fill("detail"); }, invalidate() {}};
  chat.children.splice(2, 0, body);
  chat.addChild(new Spacer(20));
  draw();
  try {
    for (const next of [7, 1, 0, 12]) {
      height = next;
      // An intermediate measure supplies neither the viewport nor a new anchor.
      chat.render(49);
      expect(view.scrollTop).not.toBe(10 + next);
      draw();
      expect(view.scrollTop).toBe(10 + next);
      expect(view.isFollowingEnd).toBe(false);
    }
    expect(paints).toBe(9);
  } finally { reading.dispose(); }
});

it("does not choose follow when an ordinary layout clamps the view to its last row", () => {
  const {view, chat, draw, reading} = reader();
  try {
    draw(6);
    expect(view.scrollTop).toBe(10);
    expect(view.isFollowingEnd).toBe(false);
    chat.addChild(new Spacer(9));
    draw(6);
    expect(view.scrollTop).toBe(10);
    view.scrollToEnd();
    chat.addChild(new Spacer(4));
    draw(6);
    expect(view.scrollTop).toBe(23);
    expect(view.isFollowingEnd).toBe(true);
  } finally { reading.dispose(); }
});

it("restores a surviving passage after the terminal width changes in regular mode", () => {
  const {view, mode, draw, apply, reading} = reader();
  try {
    mode.switchTuiMode("regular");
    mode.renderer.terminal.columns = 60;
    apply(18);
    mode.documentContainer.render(60);
    mode.switchTuiMode("fullscreen");
    draw(5, 60);
    expect(view.scrollTop).toBe(18);
    expect(view.isFollowingEnd).toBe(false);
  } finally { reading.dispose(); }
});

it("uses only observed geometry and readable cells once a layout has been taken", () => {
  const document = new Container(), chat = new Container();
  let reads = 0;
  const lines = ["", "message"];
  const child = {render: () => lines, invalidate() {}, setExpanded() {}};
  document.addChild(chat);
  chat.addChild(new Spacer(2));
  chat.addChild(child);
  const layout = observePassageLayout(document, chat);
  try {
    document.render(80);
    const displayed = layout.current()!;
    Object.defineProperty(child, "setExpanded", {get() { reads++; throw new Error("late component read"); }});
    lines[1] = "";
    const passage = capturePassage(displayed, 1, 6)!;
    expect(passage.lines[0]?.row).toBe(2);
    expect(locatePassage(displayed, passage, 6)).toBe(1);
    expect(reads).toBe(0);
  } finally { layout.release(); }
});

it("does not anchor to a message just below the requested viewport", () => {
  const {view, draw, apply, reading} = reader();
  try {
    view.scrollTo(7); // The message starts at row 12, below the five-row viewport.
    apply(18);
    draw();
    expect(view.scrollTop).toBe(7);
  } finally { reading.dispose(); }
});

it("uses native full preparation when the window cannot expose verified measured runs", () => {
  const {chat, mode, apply, draw, reading, view} = reader();
  let prepared = 0;
  Object.assign(chat, {isHoldingBack: true});
  Object.assign(mode.renderer, {prepareDocumentReflow() { prepared++; }});
  try {
    apply(18);
    draw();
    expect(prepared).toBe(1);
    expect(view.scrollTop).toBe(18);
  } finally { reading.dispose(); }
});
