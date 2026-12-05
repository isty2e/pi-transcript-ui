import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { AssistantMessageComponent, initTheme, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences } from "@earendil-works/pi-tui";
import { resolveAppearance } from "../../../src/transcript-appearance.js";
import { attachTranscriptPresentation } from "../../../src/wiring.js";

interface CompactableReply extends AssistantMessageComponent {
  compact(): boolean;
  isCompacted(): boolean;
  compactedCopy(): CompactableReply;
}

function checkThinkingSpacing() {
  initTheme("dark", false);
  const root = new Container(), chat = new Container();
  root.addChild(chat);
  const message: Parameters<AssistantMessageComponent["updateContent"]>[0] = {
    role: "assistant", content: [
      { type: "text", text: "Before reasoning" },
      { type: "thinking", thinking: "Native reasoning" },
    ], stopReason: "stop", timestamp: 1, api: "openai-codex-responses", provider: "fixture", model: "fixture",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const reply = new AssistantMessageComponent(message, true) as CompactableReply;
  chat.addChild(reply);
  const width = 80;
  const draw = () => chat.render(width).map(line => stripTerminalSequences(line).trimEnd());
  const native = draw();
  const options = { getTheme: () => ({ bold: (text: string) => text, fg: (_key: string, text: string) => text }), requestRender() {} };
  const classic = resolveAppearance();
  let look = attachTranscriptPresentation(root, { ...options, appearance: classic });
  const checkGap = (lines: string[], thinking: string) => {
    const y = lines.findIndex(line => line.includes(thinking));
    assert.ok(y >= 2, "Expected visible prose before the thinking block");
    assert.match(lines[y - 2]!, /Before reasoning$/);
    assert.equal(lines[y - 1], "");
    return y;
  };
  const click = (lines: string[], y: number) => chat.handleMouse({
    type: "click", button: "left", x: 5, y, width, height: lines.length,
    screenX: 5, screenY: y, shift: false, alt: false, ctrl: false,
  });
  try {
    const initial = draw();
    checkGap(initial, "Thinking...");
    assert.equal(reply.compact(), true);
    assert.deepEqual(draw(), initial);
    assert.ok(reply.isCompacted());

    const copy = reply.compactedCopy();
    chat.children[0] = copy;
    look = look.replace({ ...options, appearance: classic });
    const copied = draw();
    assert.deepEqual(copied, initial);
    assert.ok(copy.isCompacted());
    const label = checkGap(copied, "Thinking...");
    assert.notEqual(click(copied, label - 1)?.handled, true);
    assert.ok(copy.isCompacted());

    // Native compaction did not absorb the projected blank.
    look();
    assert.deepEqual(draw(), native);
    assert.ok(copy.isCompacted());

    // An already-compacted reply not observed by this attachment lacks block geometry.
    look = attachTranscriptPresentation(root, options);
    assert.deepEqual(draw(), native);
    assert.ok(copy.isCompacted());
    const nativeLabel = native.findIndex(line => line.includes("Thinking..."));
    assert.equal(click(native, nativeLabel)?.handled, true);
    assert.ok(!copy.isCompacted());
    checkGap(draw(), "Native reasoning");

    copy.setHideThinkingBlock(true);
    look.setAppearance(resolveAppearance({ messageAppearance: "codex", blockSpacing: "compact" }));
    const marked = draw();
    assert.match(marked[0]!, /Before reasoning$/);
    const markedLabel = checkGap(marked, "Thinking...");
    assert.equal(copy.compact(), true);
    assert.deepEqual(draw(), marked);
    assert.equal(click(marked, markedLabel)?.handled, true);
    assert.ok(!copy.isCompacted());
    checkGap(draw(), "Native reasoning");
  } finally { look(); }
}

export default function boltThinkingSpacingFixture(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const output = process.env.PI_TRANSCRIPT_UI_RUNTIME_REPORT;
    if (!output) throw new Error("Missing runtime fixture output path");
    try {
      checkThinkingSpacing();
      writeFileSync(output, JSON.stringify({ ok: true, version: VERSION, executed: 0 }));
    } catch (error) {
      writeFileSync(output, JSON.stringify({ ok: false, error: String(error),
        stack: error instanceof Error ? error.stack : undefined }));
    } finally { ctx.shutdown(); }
  });
}
