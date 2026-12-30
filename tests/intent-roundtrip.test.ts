import { expect, it } from "vitest";
import { normalizeIntent } from "../src/intent.js";
import { INTENT_ENTRY, IntentTransport } from "../src/intent-transport.js";

function purpose(transport: IntentTransport, message: object) {
  const card = {toolCallId: "call", toolName: "read", args: {}};
  transport.calls.bind(card, {lastMessage: message});
  return transport.calls.prepare(undefined).observation(card)?.purpose;
}

const parameters = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };

for (const limit of [16, 48, 256]) {
  for (const sample of ["Inspect configuration ".repeat(20), "🔎".repeat(300), "x".repeat(limit - 1) + "🔎", "é".repeat(200), "👨‍👩‍👧‍👦".repeat(100)]) {
    it(`round-trips normalized intent at ${limit} code points (${sample.slice(0, 12)})`, () => {
      const entries: unknown[] = [];
      const transport = new IntentTransport(records => entries.push({ type: "custom", customType: INTENT_ENTRY, data: records }));
      const policy = { enabled: true, language: "auto", maxLength: limit } as const;
      transport.preparePayload({ tools: [{ type: "function", function: { name: "read", parameters } }] }, [{ name: "read", parameters }], policy, () => {});
      const text = normalizeIntent(sample, limit)!;
      transport.start({role: "assistant", content: []});
      const prepared = transport.prepareMessage({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "call", name: "read", arguments: { path: "source.ts", displaySummary: text } }] }) as object;
      expect(prepared).toEqual({ role: "assistant", stopReason: "toolUse", content: [
        { type: "toolCall", id: "call", name: "read", arguments: { path: "source.ts" } },
      ] });
      expect(purpose(transport, prepared)).toBe(text);

      const restored = new IntentTransport(() => {});
      const saved = JSON.parse(JSON.stringify([...entries, {type: "message", message: prepared}]));
      restored.restore(saved);
      expect(purpose(restored, saved.at(-1).message)).toBe(text);
    });
  }
}

it.each(["x".repeat(257), "🔎".repeat(257), "x".repeat(1_000_000)])("rejects over-limit persisted records (%#)", text => {
  const transport = new IntentTransport(() => {});
  const message = {role: "assistant", stopReason: "stop", content: [{type: "toolCall", name: "read", id: "call", arguments: {}}]};
  transport.restore([{ type: "custom", customType: INTENT_ENTRY, data: [{ toolCallId: "call", text, source: "model" }] }, {type: "message", message}]);
  expect(purpose(transport, message)).toBeUndefined();
});
