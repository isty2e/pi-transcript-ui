import { Container, ScrollView, Spacer } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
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
  const draw = (height = 5) => view.updateLayout(document.render(80).length, height, () => {});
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
