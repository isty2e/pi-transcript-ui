import { expect, it } from "vitest";
import { CallHistory, INTENT_ENTRY } from "../src/transcript/calls.js";
import { progress } from "../src/tool-phase.js";

const args = () => ({command: "echo copied"});
const part = (id = "retry", input = args()) => ({type: "toolCall", name: "bash", id, arguments: input});
const message = (stopReason = "toolUse", ...content: ReturnType<typeof part>[]) =>
  ({role: "assistant", stopReason, content: content.length ? content : [part()]});
const card = (call = part()) => ({toolName: call.name, toolCallId: call.id, args: call.arguments});
const record = (text: string) => ({type: "custom", customType: INTENT_ENTRY, data: [{toolCallId: "retry", source: "model", text}]});
const result = (isError: boolean) => ({type: "message", message: {role: "toolResult", toolCallId: "retry", toolName: "bash",
  content: [{type: "text", text: "Operation aborted"}], isError}});

it("associates saved results and purposes by occurrence rather than by equal retry values", () => {
  const history = new CallHistory(), first = message("aborted"), retry = message();
  const branch = [record("discard"), {type: "message", id: "a", message: first}, record("retry purpose"),
    {type: "usage"}, {type: "message", id: "b", message: retry}, result(true)];
  history.restore(branch);
  const abandoned = card(first.content[0]), completed = card(retry.content[0]);
  history.bind(abandoned);
  history.bind(completed);
  expect(history.observation(abandoned)).toMatchObject({request: undefined, purpose: undefined, result: undefined, reports: {closed: true}});
  expect(history.observation(completed)).toMatchObject({purpose: "retry purpose", result: {isError: true}, reports: {ending: "error"}});
  const deferred = card(), ambiguous = card(), conflict = card(retry.content[0]);
  history.bind(deferred, {messageId: "b"});
  history.bind(ambiguous);
  history.bind(conflict, {lastMessage: first});
  history.bind(conflict);
  expect(history.observation(deferred)).toBe(history.observation(completed));
  expect(history.observation(ambiguous)).toBeUndefined();
  expect(history.observation(conflict)).toBeUndefined();

  history.restore([{type: "message", id: "b", message: retry}]);
  history.bind(deferred);
  expect(history.observation(deferred)).toMatchObject({purpose: undefined, result: undefined});
});

it("binds a card beyond a notice by its dispatch, not by an equal argument value", () => {
  const history = new CallHistory(), assistant = message();
  history.finalize(assistant, assistant, new Map([["retry", "current purpose"]]), new Map());
  const dispatched = card(), unrelated = card();
  const notice = {messageId: "notice"};
  history.bind(dispatched, notice);
  history.bind(unrelated, notice);
  expect(history.observation(dispatched)).toBeUndefined();

  history.execution({...unrelated, parentToolCallId: "another"});
  history.execution(dispatched);
  expect(history.observation(dispatched)).toMatchObject({purpose: "current purpose", reports: {activity: "running"}});
  expect(history.observation(unrelated)).toBeUndefined();
});

it("does not resolve a disputed ID by choosing the last card or the first result", () => {
  const history = new CallHistory(), a = message(), b = message();
  history.restore([{type: "message", message: a}, record("only b"), {type: "message", message: b}, result(false)]);
  for (const call of [a, b]) {
    const row = card(call.content[0]);
    history.bind(row);
    expect(history.observation(row)?.result).toBeUndefined();
    expect(history.observation(row)?.purpose).toBe(call === a ? undefined : "only b");
  }
  const duplicate = message("toolUse", part(), part());
  history.restore([{type: "message", message: duplicate}]);
  const disputed = card(duplicate.content[1]);
  history.bind(disputed);
  expect(history.observation(disputed)).toBeUndefined();
});

it.each([
  [{type: "custom_message"}], [{type: "compaction"}], [record("different beyond the limit")],
])("consumes pending records at %j without losing a later result", boundary => {
  const history = new CallHistory(), assistant = message();
  history.restore([record("different"), boundary]);
  history.append([{type: "message", message: assistant}, result(false)]);
  const row = card(assistant.content[0]);
  history.bind(row);
  expect(history.observation(row)).toMatchObject({purpose: undefined, reports: {ending: "ok"}});
});

it.each(["length", "toolUse", "aborted"] as const)("closes argument fragments separately from %s finalization and dispatch", reason => {
  const history = new CallHistory(), a = part("a", {command: "echo"}), b = part("b");
  const streaming = message("toolUse", a), row = card(a);
  const declarations = new Map([["bash", {type: "object"}]]);
  history.start(streaming, declarations);
  history.bind(row, {lastMessage: streaming});
  const observation = () => history.observation(row)!;
  expect(observation().provisional).toEqual({command: "echo"});
  history.update(streaming, {type: "toolcall_end", contentIndex: 0, toolCall: part("a", {command: "echo corrected"})});
  history.update(message("toolUse", a, b), {type: "toolcall_delta", contentIndex: 1});
  history.update(streaming, {type: "toolcall_delta", contentIndex: 0});
  expect(observation().provisional).toEqual({command: "echo corrected"});
  expect(progress(observation().reports).phase).toBe("unconfirmed");
  const final = message(reason, part("a", {command: ""}), b);
  history.finalize(final, final, new Map([["a", "purpose"]]), declarations);
  expect(observation().provisional).toBeUndefined();
  expect(observation().request?.args).toEqual(reason === "toolUse" ? {command: ""} : undefined);
  expect(observation().purpose).toBe(reason === "toolUse" ? "purpose" : undefined);
  if (reason !== "aborted") {
    history.execution(row);
    expect(progress(observation().reports).phase).toBe("running");
    history.execution(row, {isError: true});
    history.execution(row);
  }
  history.closeTurn();
  expect(progress(observation().reports)).toEqual({phase: "settled", status: reason === "aborted" ? "unknown" : "error"});
});

it("closes missing calls and accepts only attributable reports for a length refusal", () => {
  const a = part("a"), b = part("b"), c = part("c");
  const history = new CallHistory();
  const rows = [a, b, c].map(card);
  history.start(message("toolUse", a, b, c), new Map());
  for (const row of rows) history.bind(row);
  history.update(message("toolUse", a, b), {type: "toolcall_end", contentIndex: 0, toolCall: a});
  const refusal = message("length", a, b);
  history.finalize(refusal, refusal, new Map(), new Map());
  for (const row of rows) {
    history.execution(row);
    history.execution(row, {isError: true});
    expect(history.observation(row)).toMatchObject({provisional: undefined, request: undefined});
  }
  expect(rows.map(row => progress(history.observation(row)!.reports).status)).toEqual(["error", "error", "unknown"]);
});
