import { expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { attachTranscriptPresentation } from "../src/wiring.js";
import { ToolNavigation } from "../src/navigation.js";
import { groupingPolicy } from "../src/grouping-policy.js";
import * as readBody from "../src/read-body.js";
import * as metrics from "../src/tool-metrics.js";
import * as edits from "../src/edit-delta.js";
import * as shell from "../src/shell-session-summary.js";
import * as webRequests from "../src/web-request.js";
import { nativeTool, nativeTranscript } from "./integration/fixtures/native-components.js";
import { theme } from "./fixtures/pi-theme.js";
import { CallHistory, INTENT_ENTRY, type CallObservation } from "../src/transcript/calls.js";
import { ToolDeclarations, parametersAt } from "../src/tool-declarations.js";
import { joinLine } from "../src/display.js";
import { groupSummary } from "../src/group-summary.js";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { progress } from "../src/tool-phase.js";

const readCall = (history: CallHistory, row: Parameters<CallHistory["bind"]>[0]) =>
  history.prepare(undefined).observation(row);
function recordedArguments(observation: CallObservation | undefined) {
  const request = observation?.request;
  return request && "args" in request ? request.args : undefined;
}
const summaryOf = (toolName: string, call: CallObservation) =>
  interpretToolSummary({...call, toolName, lifecycle: {kind: "native", ...progress(call.reports)}});
const args = () => ({command: "echo copied"});
const part = (id = "retry", input = args()) => ({type: "toolCall", name: "bash", id, arguments: input});
const message = (stopReason = "toolUse", ...content: ReturnType<typeof part>[]) =>
  ({role: "assistant", stopReason, content: content.length ? content : [part()]});
const card = (call = part()) => ({toolName: call.name, toolCallId: call.id, args: call.arguments});
const record = (text: string) => ({type: "custom", customType: INTENT_ENTRY, data: [{toolCallId: "retry", source: "model", text}]});
const result = (isError: boolean) => ({type: "message", message: {role: "toolResult", toolCallId: "retry", toolName: "bash",
  content: [{type: "text", text: "Operation aborted"}], isError}});

it("does not adopt an interrupted history scan over a replacement branch", () => {
  const history = new CallHistory();
  const old = message(), replacement = message();
  const next = {type: "message", id: "next", message: replacement};
  const path = [{type: "message", id: "previous", get message() {
    history.restore([next]);
    return old;
  }}];
  const stale = history.prepare(path);
  const row = card(replacement.content[0]);
  history.bind(row, {messageId: "next"});
  expect(stale.observation(row)).toBeUndefined();
  expect(recordedArguments(readCall(history, row))).toEqual(replacement.content[0]!.arguments);
});

it("retains exactly the history addresses it inspected, without reading the path again", () => {
  const history = new CallHistory();
  const requested = message(), unrelated = message();
  const source = vi.fn(() => ({type: "message", id: "other", message: unrelated}))
    .mockReturnValueOnce({type: "message", id: "first", message: requested});
  const path = [source];
  Object.defineProperty(path, 0, {get: source});
  history.prepare(path);
  const row = card(requested.content[0]);
  history.bind(row, {messageId: "first"});
  expect(recordedArguments(readCall(history, row))).toEqual(requested.content[0]!.arguments);
  expect(source).toHaveBeenCalledOnce();
});

it("associates saved results and purposes by occurrence rather than by equal retry values", () => {
  const history = new CallHistory(), first = message("aborted"), retry = message();
  const branch = [record("discard"), {type: "message", id: "a", message: first}, record("retry purpose"),
    {type: "usage"}, {type: "message", id: "b", message: retry}, result(true)];
  history.restore(branch);
  const abandoned = card(first.content[0]), completed = card(retry.content[0]);
  history.bind(abandoned);
  history.bind(completed);
  expect(readCall(history, abandoned)).toMatchObject({request: undefined, purpose: undefined, result: undefined, reports: {closed: true}});
  expect(readCall(history, completed)).toMatchObject({purpose: "retry purpose", result: {isError: true}, reports: {ending: "error"}});
  const deferred = card(), ambiguous = card(), conflict = card(retry.content[0]);
  history.bind(deferred, {messageId: "b"});
  history.bind(ambiguous);
  history.bind(conflict, {lastMessage: first});
  history.bind(conflict);
  expect(readCall(history, deferred)).toEqual(readCall(history, completed));
  expect(readCall(history, ambiguous)).toBeUndefined();
  expect(readCall(history, conflict)).toBeUndefined();

  history.restore([{type: "message", id: "b", message: retry}]);
  history.bind(deferred);
  expect(readCall(history, deferred)).toMatchObject({purpose: undefined, result: undefined});
});

it("binds a card beyond a notice by its dispatch, not by an equal argument value", () => {
  const history = new CallHistory(), assistant = message();
  history.finalize(assistant, assistant, new Map([["retry", "current purpose"]]), new Map());
  const dispatched = card(), unrelated = card();
  const notice = {messageId: "notice"};
  history.bind(dispatched, notice);
  history.bind(unrelated, notice);
  expect(readCall(history, dispatched)).toBeUndefined();

  history.execution({...unrelated, parentToolCallId: "another"});
  history.execution(dispatched);
  expect(readCall(history, dispatched)).toMatchObject({purpose: "current purpose", reports: {activity: "running"}});
  expect(readCall(history, unrelated)).toBeUndefined();
});

it("does not resolve a disputed ID by choosing the last card or the first result", () => {
  const history = new CallHistory(), a = message(), b = message();
  history.restore([{type: "message", message: a}, record("only b"), {type: "message", message: b}, result(false)]);
  for (const call of [a, b]) {
    const row = card(call.content[0]);
    history.bind(row);
    expect(readCall(history, row)?.result).toBeUndefined();
    expect(readCall(history, row)?.purpose).toBe(call === a ? undefined : "only b");
  }
  const duplicate = message("toolUse", part(), part());
  history.restore([{type: "message", message: duplicate}]);
  const disputed = card(duplicate.content[1]);
  history.bind(disputed);
  expect(readCall(history, disputed)).toBeUndefined();
});

it.each([
  [{type: "custom_message"}], [{type: "compaction"}], [record("different beyond the limit")],
])("consumes pending records at %j without losing a later result", boundary => {
  const history = new CallHistory(), assistant = message();
  history.restore([record("different"), boundary, {type: "message", message: assistant}, result(false)]);
  const row = card(assistant.content[0]);
  history.bind(row);
  expect(readCall(history, row)).toMatchObject({purpose: undefined, reports: {ending: "ok"}});
});

it.each(["length", "toolUse", "aborted"] as const)("closes argument fragments separately from %s finalization and dispatch", reason => {
  const history = new CallHistory(), a = part("a", {command: "echo"}), b = part("b");
  const streaming = message("toolUse", a), row = card(a);
  const declarations = new Map([["bash", launcher]]);
  history.start(streaming, declarations);
  history.bind(row, {lastMessage: streaming});
  const observation = () => readCall(history, row)!;
  expect(observation().provisional).toEqual({command: "echo"});
  history.update(streaming, {type: "toolcall_end", contentIndex: 0, toolCall: part("a", {command: "echo corrected"})});
  history.update(message("toolUse", a, b), {type: "toolcall_delta", contentIndex: 1});
  history.update(streaming, {type: "toolcall_delta", contentIndex: 0});
  expect(observation().provisional).toEqual({command: "echo corrected"});
  expect(progress(observation().reports).phase).toBe("unconfirmed");
  const final = message(reason, part("a", {command: ""}), b);
  history.finalize(final, final, new Map([["a", "purpose"]]), declarations);
  expect(observation().provisional).toBeUndefined();
  if (reason === "toolUse") expect(summaryOf("bash", observation()).target).toMatchObject({kind: "command", command: ""});
  else expect(observation().request).toBeUndefined();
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
    expect(readCall(history, row)).toMatchObject({provisional: undefined, request: undefined});
  }
  expect(rows.map(row => progress(readCall(history, row)!.reports).status)).toEqual(["error", "error", "unknown"]);
});

const launcher = {type: "object", properties: {command: {type: "string"}}, required: ["command"]};
const declaration = (id: string, parameters: unknown) => ({type: "message", id,
  message: {role: "system", toolsAdded: [{name: "bash", parameters}]}});

it("reselects an earlier declaration after an omission without rereading its source", () => {
  const change = new ToolDeclarations();
  const read = vi.fn(() => launcher);
  const initial = declaration("initial", launcher), newer = declaration("newer", {type: "number"});
  Object.defineProperty(initial.message.toolsAdded[0]!, "parameters", {get: read});
  for (const entry of [initial, newer]) change.append(entry as never, entry.message);
  change.beginAssistant();
  const before = change.parameters();
  read.mockImplementation(() => { throw new Error("earlier declaration"); });
  change.append({type: "context_edit", id: "edit", targetId: newer.id, replacement: null} as never, undefined);
  change.beginAssistant();
  expect(parametersAt(change.parameters(), "bash")).toEqual(launcher);
  expect(parametersAt(before, "bash")).toEqual({type: "number"});
  expect(read).toHaveBeenCalledOnce();
});

it("uses the declarations on the selected branch even when a live retry had the same id", () => {
  const history = new CallHistory(), retry = message();
  const earlier = declaration("first", structuredClone(launcher));
  const later = declaration("second", {type: "number"});
  const replay = {type: "message", id: "replay", message: message()};
  const row = card(replay.message.content[0]);
  history.start(retry, new Map([["bash", {type: "array"}]]));
  history.finalize(retry, retry, new Map(), new Map());
  history.restore([earlier, later, replay]);
  history.bind(row);
  expect(readCall(history, row)?.parameters).toEqual({type: "number"});
  history.restore([earlier, replay]);
  history.bind(row);
  const pass = history.prepare(undefined);
  const prior = pass.observation(row)!;
  expect(prior.parameters).toEqual(launcher);
  earlier.message.toolsAdded[0]!.parameters = null;
  expect(readCall(history, row)?.parameters).toBeNull();
  expect(prior.parameters).toEqual(launcher);
  earlier.message.toolsAdded.length = 0;
  expect(readCall(history, row)?.parameters).toBeUndefined();
});

const web = {type: "object", properties: {search_query: {type: "array", items: {
  type: "object", properties: {q: {type: "string"}}, required: ["q"],
}}}};

it("captures nested input before dispatch and never consults the event, a cloned bag or a detached copy for later updates", () => {
  const history = new CallHistory(), base = {cwd: "/work", home: "/home"};
  const query = {q: "submitted"}, input = {search_query: [query]};
  const assistant = {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id: "w", name: "web_run", arguments: input}]};
  const row = {toolCallId: "w", toolName: "web_run", args: structuredClone(input)};
  history.start(assistant, new Map([[row.toolName, web]]), base);
  const decode = vi.spyOn(webRequests, "webActions");
  const expired = vi.fn(() => { throw Error("detached"); });
  try {
    history.finalize(assistant, assistant, new Map(), new Map());
    history.execution(row);
    history.bind(row);
    base.cwd = "/another";
    Object.defineProperty(query, "q", {get: expired});
    Object.defineProperty(assistant.content[0]!, "arguments", {get: expired});
    row.args.search_query[0]!.q = "hook";
    Object.defineProperty(row, "args", {get: expired});
    expect(decode).toHaveBeenCalledOnce();
    // Invalidate the actual ingress bag too, even if it is a detached copy.
    Object.defineProperty(decode.mock.calls[0]![1]!, "search_query", {get: expired});
    const observed = readCall(history, row)!;
    expect(observed.pathBase?.cwd).toBe("/work");
    expect(summaryOf(row.toolName, observed).target).toMatchObject({kind: "web", request: {query: "submitted"}});
    history.execution({toolCallId: "w", toolName: "web_run"}, {isError: false});
    expect(summaryOf(row.toolName, readCall(history, row)!).target).toMatchObject({kind: "web", request: {query: "submitted"}});
    expect(expired).not.toHaveBeenCalled();
    expect(decode).toHaveBeenCalledOnce();
  } finally { decode.mockRestore(); }
});

it("switches to the matched active request without changing a supplied summary", () => {
  const history = new CallHistory(), query: {q?: string} = {q: "submitted"};
  const input = {search_query: [query]}, name = "web_run";
  const assistant = {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id: "w", name, arguments: input}]};
  history.finalize(assistant, assistant, new Map(), new Map([[name, web]]));
  const shared = {toolCallId: "w", toolName: name, args: input}, copy = {...shared, args: structuredClone(input)};
  history.bind(shared);
  history.bind(copy, {lastMessage: assistant});
  const entries = [{type: "message", id: "a", message: assistant}];
  expect(summaryOf(name, readCall(history, shared)!).target).toMatchObject({request: {query: "submitted"}});
  query.q = "active";
  const first = history.prepare(entries);
  expect(first.observation(shared)).toBe(first.observation(copy));
  const supplied = summaryOf(name, first.observation(copy)!);
  delete query.q;
  const second = history.prepare(entries);
  expect(summaryOf(name, second.observation(shared)!).target).toEqual({kind: "none"});
  expect(supplied.target).toMatchObject({kind: "web", request: {query: "active"}});
  assistant.content[0]!.arguments = {search_query: [{q: "replacement"}]};
  expect(summaryOf(name, readCall(history, copy)!).target).toMatchObject({request: {query: "replacement"}});
  Object.defineProperty(assistant.content[0]!, "arguments", {get() { throw new Error("withdrawn"); }});
  expect(readCall(history, copy)?.request).toBeUndefined();
});

it("binds duplicate cards on placement and reads the recorded payload once when the menu needs it", () => {
  initTheme();
  const {root, chat} = nativeTranscript(), calls = new CallHistory();
  const name = "read", id = "later", args = {path: "before.txt"};
  const parameters = {type: "object", properties: {path: {type: "string"}}, required: ["path"]};
  const body = vi.fn(() => [{type: "text", text: "contents"}]);
  const valid = vi.fn(() => undefined);
  const part = {type: "toolCall", id, name, arguments: args, get argumentsError() { return valid(); }};
  const assistant = {role: "assistant", stopReason: "toolUse", content: [part]};
  const reply = {role: "toolResult", toolName: name, toolCallId: id, isError: false, get content() { return body(); }};
  calls.restore([{type: "message", message: {role: "system", toolsAdded: [{name, parameters}]}},
    {type: "message", message: assistant}, {type: "message", message: reply}]);
  const detach = attachTranscriptPresentation(root, {calls, getTheme: () => theme, requestRender: vi.fn(),
    grouping: groupingPolicy({exploration: [], mutation: [], style: "none"})});
  try {
    for (let i = 0; i < 2; i++) chat.addChild(nativeTool({name, id, args, definition: undefined}));
    const navigation = new ToolNavigation(detach.targets);
    valid.mockClear();
    body.mockClear();
    navigation.act("up");
    expect(valid).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
    part.arguments = {path: "after.txt"};
    chat.children[0]!.invalidate();
    const menu = navigation.menu();
    expect(menu.items).toHaveLength(2);
    for (const row of menu.items) expect(row.label).toContain("after.txt");
    expect(valid).toHaveBeenCalledOnce();
    expect(body).toHaveBeenCalledOnce();

    const [first, second] = menu.items;
    body.mockClear();
    detach.bulk(() => {
      part.arguments = {path: "fresh.txt"};
      chat.children[0]!.invalidate();
      expect(first!.label).toContain("fresh.txt");
      expect(second!.label).toContain("fresh.txt");
      expect(body).toHaveBeenCalledOnce();
      part.arguments = {path: "delivery.txt"};
      chat.children[0]!.invalidate();
      expect(first!.label).toContain("delivery.txt");
      expect(second!.label).toContain("delivery.txt");
      expect(body).toHaveBeenCalledTimes(2);
    });
  } finally { detach(); }
});

it("shares one live history check between real cards when navigation sees a nested correction first", () => {
  initTheme();
  const {root, chat} = nativeTranscript(), calls = new CallHistory();
  const name = "web_run", id = "query", item: {q?: string} = {q: "before"};
  const actions = vi.fn(() => [item]);
  const args = {get search_query() { return actions(); }};
  const payload = {type: "toolCall", id, name, arguments: args};
  const assistant = {role: "assistant", stopReason: "toolUse", content: [payload]};
  const reply = {role: "toolResult", toolName: name, toolCallId: id, isError: false};
  calls.restore([{type: "message", message: {role: "system", toolsAdded: [{name, parameters: web}]}},
    {type: "message", message: assistant}, {type: "message", message: reply}]);
  for (let index = 0; index < 2; index++) chat.addChild(nativeTool({name, id, args, definition: undefined}));
  const detach = attachTranscriptPresentation(root, {calls, getTheme: () => theme, requestRender: vi.fn(),
    grouping: groupingPolicy({exploration: [], mutation: [], style: "none"})});
  const decode = vi.spyOn(webRequests, "webActions");
  const body = vi.spyOn(metrics, "observeBody");
  try {
    const navigation = new ToolNavigation(detach.targets);
    navigation.act("up");
    expect(body).not.toHaveBeenCalled();
    const current = vi.fn(() => "current");
    Object.defineProperty(item, "q", {get: current, configurable: true});
    chat.children[0]!.invalidate();
    // Pi also reads the request while rebuilding its native body.
    actions.mockClear(); current.mockClear(); decode.mockClear();
    const labels = navigation.menu().items.map(target => target.label);
    expect(body).toHaveBeenCalledOnce();
    expect(labels).toHaveLength(2);
    for (const label of labels) expect(label).toContain("current");
    expect(actions).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledOnce();
    expect(current).toHaveBeenCalledOnce();
    delete item.q;
    chat.children[0]!.invalidate();
    actions.mockClear();
    for (const target of detach.targets()) expect(target.label).not.toContain("current");
    expect(actions).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledTimes(2);
  } finally { body.mockRestore(); decode.mockRestore(); detach(); }
});

it("publishes a corrected active ending on the first read and preserves it when only the body is withdrawn", () => {
  const history = new CallHistory(), assistant = message(), row = card(assistant.content[0]);
  history.finalize(assistant, assistant, new Map(), new Map());
  history.bind(row);
  history.execution(row, {isError: false});
  const reply = result(true);
  const entries = [{type: "message", id: "a", message: assistant}, reply];
  const read = () => history.prepare(entries).observation(row)!;
  expect(read().reports).toEqual({ending: "error"});
  expect(read().reports).toEqual({ending: "error"});
  Reflect.deleteProperty(reply.message, "content");
  expect(read()).toMatchObject({reports: {ending: "error"}, result: {isError: true}});
  expect(summaryOf("bash", read()).body).toBe("absent");
  entries.pop();
  expect(read()).toMatchObject({reports: {closed: true}, result: undefined});
});

it("checks current argument ownership before resolving a new mount even when a prior pass saw a different owner", () => {
  const history = new CallHistory(), first = message(), second = message();
  const entries = [{type: "message", id: "first", message: first}, record("current"), {type: "message", id: "second", message: second}];
  history.restore(entries);
  second.content[0]!.arguments = first.content[0]!.arguments;
  first.content[0]!.arguments = {command: "replacement"};
  const row = card(second.content[0]);
  history.bind(row, {messageId: "second"});
  expect(history.prepare(entries).observation(row)?.purpose).toBe("current");
});

it("joins Pi's in-place handoff and its prepared message but not a new branch reusing the same identifiers", () => {
  const history = new CallHistory(), original = message(), prepared = message();
  history.start(original, new Map());
  history.finalize(original, prepared, new Map([["retry", "submitted"]]), new Map());
  const row = card(prepared.content[0]);
  history.bind(row, {lastMessage: prepared, messageId: "a"});
  Object.assign(original, prepared);
  const entry = {type: "message", id: "a", message: original};
  expect(history.prepare([entry]).observation(row)?.purpose).toBe("submitted");
  entry.message = message("toolUse", part("retry", {command: "corrected"}));
  expect(recordedArguments(history.prepare([entry]).observation(row))).toEqual({command: "corrected"});

  const replacement = {type: "message", id: "a", message: message()};
  const selected = history.prepare([record("another branch"), replacement]);
  const other = card(replacement.message.content[0]);
  history.bind(other, {lastMessage: replacement.message, messageId: "a"});
  expect(selected.observation(row)).toBeUndefined();
  expect(selected.observation(other)?.purpose).toBe("another branch");
});

it("addresses only the indexed position as one response grows, then reconciles the whole final batch", () => {
  const history = new CallHistory();
  const input: ReturnType<typeof part>[] = [];
  let positions = 0;
  const content = new Proxy(input, {get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) positions++;
    return Reflect.get(target, key, receiver);
  }});
  const stream = {role: "assistant", stopReason: "toolUse", content};
  history.start(stream, new Map([["bash", launcher]]));
  for (let index = 0; index < 250; index++) {
    input.push(part(String(index), {command: `echo ${index}`}));
    history.update(stream, {type: "toolcall_delta", contentIndex: index});
  }
  expect(positions).toBe(input.length);
  const first = card(input[0]), disputed = card(input[1]);
  history.bind(first);
  history.bind(disputed);
  expect(readCall(history, first)?.provisional).toEqual({command: "echo 0"});
  input[0] = part("0", {command: "corrected"});
  input.push(part("1"));
  const accepted = history.finalize(stream, stream, new Map([["1", "ambiguous"]]), new Map());
  expect(accepted).toEqual([]);
  expect(summaryOf("bash", readCall(history, first)!).target).toMatchObject({command: "corrected"});
  expect(readCall(history, disputed)).toBeUndefined();
  expect(positions).toBeLessThanOrEqual(2 * input.length);
});

it("restores a single claimant only after every competing stream slot has gone", () => {
  const history = new CallHistory(), first = part("id", {command: "kept"});
  const stream = message("toolUse", first, part("id"), part("id"));
  const row = card(first);
  history.start(stream, new Map([["bash", launcher]]));
  history.bind(row, {lastMessage: stream});
  expect(readCall(history, row)).toBeUndefined();
  stream.content.pop();
  history.update(stream);
  expect(readCall(history, row)).toBeUndefined();
  stream.content.pop();
  history.update(stream);
  expect(readCall(history, row)?.provisional).toEqual({command: "kept"});
});

it("keeps an ended fragment until independent evidence settles the field or the attempt ends", () => {
  const history = new CallHistory(), stream = message("toolUse", part("a", {command: "first\nsecond"}));
  const row = card(stream.content[0]);
  history.start(stream, new Map([["bash", launcher]]));
  history.bind(row);
  const partialRead = vi.fn(() => ({command: "not a snapshot"}));
  Object.defineProperty(stream.content[0]!, "arguments", {get: partialRead, configurable: true});
  history.update(stream, {type: "toolcall_end", contentIndex: 0});
  expect(partialRead).not.toHaveBeenCalled();
  Object.defineProperty(stream.content[0]!, "arguments", {value: {}, writable: true});
  const summary = () => {
    const observation = readCall(history, row)!;
    return interpretToolSummary({...observation, toolName: "bash", lifecycle: {kind: "native", phase: progress(observation.reports).phase}});
  };
  const preview = summary();
  expect(preview.target).toEqual({kind: "opaque-command", command: "first", provisional: true, hasMoreLines: true});
  const line = joinLine(toolSummaryLine(preview, {layout: {width: 120}}));
  expect(line).toContain("first […]");
  expect(line).not.toContain("second");
  const heading = joinLine(groupSummary({members: [preview, preview], expanded: false}, "pi", "activity"));
  expect(heading).toContain("2 commands");
  expect(heading).not.toContain("first");
  const entries = [{type: "message", id: "a", message: stream}];
  for (const args of [{command: ""}, {}, {command: null}]) {
    Object.assign(stream.content[0]!, {arguments: args});
    const observed = history.prepare(entries).observation(row)!;
    expect(recordedArguments(observed)).toEqual(args);
    expect(observed.provisional).toBeUndefined();
    history.prepare([]);
    expect(summary().target).toEqual(preview.target);
  }
  history.abandon();
  expect(readCall(history, row)?.provisional).toBeUndefined();
  history.restore([{type: "message", message: {...stream, stopReason: "aborted"}}]);
  history.bind(row);
  expect(readCall(history, row)?.request).toBeUndefined();
  expect(readCall(history, row)?.provisional).toBeUndefined();
});

it.each([{}, {command: null}, {command: ""}])("replaces a live fragment with the supplied closing snapshot %j", args => {
  const history = new CallHistory(), stream = message(), row = card(stream.content[0]);
  history.start(stream, new Map());
  history.bind(row);
  history.update(stream, {type: "toolcall_end", contentIndex: 0, toolCall: {...part(), arguments: args}});
  expect(readCall(history, row)?.provisional?.command).toBe(args.command === "" ? "" : undefined);
  expect(readCall(history, row)?.request).toBeUndefined();
});

it("updates shell modes and receipts separately when a saved record changes in place", () => {
  const history = new CallHistory(), name = "write_stdin", id = "terminal";
  const parameters = {type: "object", properties: {session_id: {type: "number"}, chars: {type: "string"}, terminate: {type: "boolean"}},
    required: ["session_id"]};
  const input: {session_id: number; chars?: string; terminate?: boolean} = {session_id: 0};
  const assistant = {type: "message", message: {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id, name, arguments: input}]}};
  const reply = {role: "toolResult", toolCallId: id, toolName: name, isError: false, details: {} as Record<string, unknown>};
  const row = {toolCallId: id, toolName: name, args: input};
  history.restore([{type: "message", message: {role: "system", toolsAdded: [{name, parameters}]}}, assistant, {type: "message", message: reply}]);
  history.bind(row);
  const summary = () => {
    const observed = readCall(history, row)!;
    return interpretToolSummary({...observed, toolName: name, lifecycle: {kind: "native", ...progress(observed.reports)}});
  };
  expect(summary()).toMatchObject({operation: "check-output", shell: {receipt: undefined, exitCode: undefined}});
  reply.details = {output: "", wall_time_seconds: 0, exit_code: 0};
  const readTraces = vi.fn(() => { throw new Error("unrelated evidence"); });
  Object.defineProperty(reply.details, "traces", {get: readTraces, enumerable: true});
  expect(summary()).toMatchObject({operation: "check-output", shell: {receipt: "No new output", exitCode: 0}});
  expect(readTraces).not.toHaveBeenCalled();
  reply.details.output = "received";
  expect(summary().shell?.receipt).toBe("Received output");
  input.chars = " ";
  expect(summary()).toMatchObject({operation: "send-input", shell: {receipt: undefined}});
  delete input.chars;
  input.terminate = true;
  reply.details = {};
  expect(summary()).toMatchObject({operation: "request-stop", shell: {exitCode: undefined}});
});

it("does not borrow shell defaults or a continuation while a launch is provisional", () => {
  const history = new CallHistory(), name = "exec_command";
  const parameters = {type: "object", properties: {cmd: {type: "string"}, shell: {type: "string"}}, required: ["cmd"]};
  const input = {cmd: "set -e\necho ready"};
  const assistant = {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id: "launch", name, arguments: input}]};
  const row = {toolCallId: "launch", toolName: name, args: input};
  history.start(assistant, new Map([[name, parameters]]));
  history.bind(row);
  const summary = () => {
    const observed = readCall(history, row)!;
    return interpretToolSummary({...observed, toolName: name, missingShell: "bash", lifecycle: {kind: "native", ...progress(observed.reports)}});
  };
  expect(summary()).toMatchObject({operation: "run", target: {kind: "opaque-command", command: "set -e", provisional: true, hasMoreLines: true}});
  expect(summary().shell?.receipt).toBeUndefined();
  history.finalize(assistant, assistant, new Map(), new Map());
  history.execution(row, {isError: false, details: {chunk_id: "receipt", session_id: 7, output: "", wall_time_seconds: 0}});
  expect(summary()).toMatchObject({operation: "run", target: {kind: "command"}, shell: {receipt: "Started", exitCode: undefined}});
});

it("withholds an inaccessible path without re-reading its entries or retiring the surviving call", () => {
  const history = new CallHistory(), saved = message(), mounted = card(saved.content[0]);
  const path = [{type: "message", id: "saved", message: saved}];
  history.restore(path);
  history.bind(mounted);
  expect(recordedArguments(history.prepare(path).observation(mounted))).toEqual(args());
  const current = vi.fn(() => ({command: "updated"}));
  Object.defineProperty(saved.content[0]!, "arguments", {get: current});
  const hidden = history.prepare(null);
  expect(hidden.hasClaimant(mounted)).toBe(true);
  expect(hidden.observation(mounted)).toBeUndefined();
  expect(current).not.toHaveBeenCalled();
  expect(recordedArguments(history.prepare(path).observation(mounted))).toEqual({command: "updated"});
  expect(current).toHaveBeenCalledOnce();
});

it("does not join a late card to a retry when an indexed branch becomes unavailable", () => {
  const history = new CallHistory(), shared = args(), late = card(part("retry", shared));
  const abandoned = message("aborted", part("retry", shared)), other = message("toolUse", part("other"));
  const path = [abandoned, other].map(message => ({type: "message", message}));
  history.restore(path);
  const sibling = card(other.content[0]);
  history.bind(sibling);
  expect(history.prepare(path).observation(sibling)?.request).toBeDefined();
  const retry = message("toolUse", part("retry", shared));
  history.finalize(retry, retry, new Map([["retry", "live"]]), new Map());
  history.bind(late);
  const live = card();
  history.bind(live, {lastMessage: retry});
  const unavailable = history.prepare(null);
  expect(unavailable.observation(late)).toBeUndefined();
  expect(unavailable.observation(live)?.purpose).toBe("live");
  late.args = args();
  expect(history.prepare(path).observation(late)).toMatchObject({purpose: undefined, request: undefined});
});

it("keeps a Write target independent of an unreadable sibling and never revives the old size", () => {
  const history = new CallHistory(), input = {path: "notes", content: "text"};
  const declaration = {type: "object", properties: {path: {type: "string"}, content: {type: "string"}}, required: ["path", "content"]};
  const row = {toolName: "write", toolCallId: "w", args: input};
  const msg = {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id: "w", name: "write", arguments: input}]};
  const entries = [{type: "message", id: "a", message: msg}];
  history.bind(row);
  const read = () => interpretToolSummary({toolName: "write", parameters: declaration,
    request: history.prepare(entries).observation(row)?.request, result: {isError: false},
    lifecycle: {kind: "native", phase: "settled"}});
  expect(read().metrics.submitted).toEqual({kind: "known", value: 1});
  Object.defineProperty(input, "content", {configurable: true, get() { throw Error("expired"); }});
  const current = read();
  expect(current.metrics.submitted.kind).toBe("unavailable");
  expect(current.targets?.[0]?.path).toBe("notes");
  Object.defineProperty(input, "content", {value: ""});
  Object.defineProperty(input, "path", {get() { throw Error("expired"); }});
  const empty = read();
  expect(empty.targets).toBeUndefined();
  expect(empty.metrics.submitted).toEqual({kind: "known", value: 0});
});

it("discovers competing keys without sampling unmounted requests, purposes or results", () => {
  const history = new CallHistory();
  const nested = vi.fn(() => { throw Error("unmounted"); });
  const payload = vi.fn(() => undefined), witness = vi.fn();
  const copies = new Set<unknown>();
  const key = vi.fn((id: string) => id);
  const entries = Array.from({length: 120}, (_, i) => {
    const id = `call-${i}`;
    const edits = [{get oldText() { return nested(); }, newText: "after"}];
    const truncation = {get content() { return nested(); }};
    const input = {edits}, details = {truncation};
    copies.add(edits);
    copies.add(truncation);
    return [
      {type: "custom", customType: INTENT_ENTRY, data: [{source: "model", toolCallId: id, get text() { return payload(); }}]},
      {type: "message", id, message: {role: "assistant", stopReason: "toolUse", content: [{
        type: "toolCall", name: "edit", get id() { return key(id); },
        get arguments() { witness(); return input; }, get argumentsError() { return payload(); },
      }]}},
      {type: "message", message: {role: "toolResult", toolName: "edit", toolCallId: id, get details() { payload(); return details; },
        get content() { return payload(); }, get isError() { return payload(); }}},
    ];
  }).flat();
  const assistant = message(), row = card(assistant.content[0]);
  const path = [...entries, {type: "message", id: "active", message: assistant}, result(false)];
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    history.restore(path);
    history.bind(row);
    const unrelated = card(part("standalone"));
    history.bind(unrelated);
    expect(witness).not.toHaveBeenCalled();
    for (const expectedWitnesses of [120, 0]) {
      key.mockClear(); witness.mockClear();
      const pass = history.prepare(path);
      expect(pass.observation(unrelated)).toBeUndefined();
      expect(pass.hasClaimant(unrelated)).toBe(false);
      expect(witness).not.toHaveBeenCalled();
      for (let i = 0; i < 120; i++) {
        expect(pass.hasClaimant({toolName: "edit", toolCallId: `call-${i}`, args: {}})).toBe(true);
        expect(pass.observation(row)?.reports).toEqual({ending: "ok"});
      }
      expect(key).toHaveBeenCalledTimes(120);
      expect(witness).toHaveBeenCalledTimes(expectedWitnesses);
    }
    expect(nested).not.toHaveBeenCalled();
    expect(payload).not.toHaveBeenCalled();
    expect(clone.mock.calls.filter(([value]) => copies.has(value))).toHaveLength(0);
  } finally { clone.mockRestore(); }
});

it("admits a late card only after checking the whole batch, then shares one request and first reply through compaction", () => {
  const history = new CallHistory(), first = part(), competitor = part("other");
  const assistant = message("toolUse", first, competitor), row = card(first), copy = card();
  const command = vi.fn(() => "echo current"), status = vi.fn(() => false), unmatched = vi.fn(() => true);
  Object.defineProperty(first.arguments, "command", {get: command});
  const reply = result(false), later = result(true);
  Object.defineProperty(reply.message, "isError", {get: status});
  Object.defineProperty(later.message, "isError", {get: unmatched});
  const path = [declaration("system", launcher), record("late"), {type: "message", id: "a", message: assistant}, reply, later];
  history.prepare(path);
  competitor.id = first.id;
  const disputed = history.prepare(path);
  history.bind(row, {messageId: "a"});
  expect(disputed.observation(row)).toBeUndefined();
  expect(command).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
  competitor.id = "other";
  const pass = history.prepare(path);
  const accepted = pass.observation(row);
  expect(accepted).toMatchObject({purpose: "late", reports: {ending: "ok"}});
  expect(summaryOf("bash", accepted!).target).toMatchObject({command: "echo current"});
  history.copyWitness(row, copy)();
  history.release(row);
  for (let i = 0; i < 5; i++) expect(pass.observation(copy)).toBe(accepted);
  expect(command).toHaveBeenCalledOnce();
  expect(status).toHaveBeenCalledOnce();
  expect(unmatched).not.toHaveBeenCalled();
  reply.message.toolCallId = "unrelated";
  const changed = history.prepare(path).observation(copy);
  expect(changed?.reports).toEqual({ending: "error"});
  expect(unmatched).toHaveBeenCalledOnce();
  expect(status).toHaveBeenCalledOnce();
});

it.each([false, true])("keeps a verified history handoff through caller interruption (mounted: %s)", mounted => {
  const history = new CallHistory(), assistant = message(), row = card(assistant.content[0]);
  const entry = {type: "message", id: "assistant", message: assistant};
  history.finalize(assistant, assistant, new Map([["retry", "live"]]), new Map([["bash", launcher]]));
  history.execution(row, {isError: true});
  if (mounted) history.bind(row, {messageId: entry.id});
  let reading = true;
  const first = history.prepare([entry, result(false)], undefined, () => reading);
  reading = false;
  expect(first.observation(row)).toBeUndefined();
  history.prepare([]);
  const fresh = card(assistant.content[0]);
  history.bind(fresh, {messageId: entry.id});
  const later = history.prepare([record("replacement"), entry]);
  expect(later.observation(fresh)).toMatchObject({purpose: "replacement", result: undefined, reports: {closed: true}});
});

it("retires an unmounted handoff on withdrawal but not on failed lookup", () => {
  const history = new CallHistory(), assistant = message(), row = card(assistant.content[0]);
  const entry = {type: "message", id: "assistant", message: assistant};
  history.finalize(assistant, assistant, new Map([["retry", "live"]]), new Map([["bash", launcher]]));
  history.execution(row, {isError: true});
  const recorded = result(false);
  history.prepare([entry, recorded]);
  history.bind(row, {messageId: entry.id});
  expect(history.prepare(null).observation(row)).toBeUndefined();
  const current = history.prepare([entry]).observation(row);
  expect(current).toMatchObject({purpose: "live", result: undefined, reports: {closed: true}});
  expect(history.prepare(null).observation(row)).toBeUndefined();
  expect(history.prepare([entry]).observation(row)?.reports).toEqual({closed: true});
  expect(history.prepare([]).observation(row)).toBeUndefined();
  const fresh = card(assistant.content[0]);
  history.bind(fresh, {messageId: entry.id});
  const restored = history.prepare([record("replacement"), entry, recorded]);
  expect(restored.observation(row)).toBeUndefined();
  expect(restored.observation(fresh)).toMatchObject({purpose: "replacement", reports: {ending: "ok"}});
});

it.each([false, true])("keeps a launcher's reply requirements independent of request handoff (handoff first: %s)", first => {
  const history = new CallHistory(), assistant = message(), row = card(assistant.content[0]);
  const path = [{type: "message", message: assistant}];
  history.finalize(assistant, assistant, new Map(), new Map([["bash", launcher]]));
  history.execution(row);
  history.bind(row);
  if (first) history.prepare(path);
  const text = vi.fn(() => "line\n".repeat(10_000));
  const decoders = [vi.spyOn(metrics, "countTextLines"), vi.spyOn(readBody, "readReport"),
    vi.spyOn(edits, "countPatchChanges"), vi.spyOn(shell, "shellEvidence")];
  try {
    history.execution(row, {isError: false, content: [{type: "text", get text() { return text(); }}], details: {patch: "unrelated"}});
    for (const read of [text, ...decoders]) expect(read).not.toHaveBeenCalled();
    expect(history.prepare(path).observation(row)?.reports).toEqual({ending: "ok"});
  } finally { for (const decoder of decoders) decoder.mockRestore(); }
});

it.each([false, true])("keeps a delivered reply usable when a mixed request changes mode (initial Edit: %s)", editFirst => {
  const history = new CallHistory();
  const name = "apply_patch";
  const parameters = {type: "object", required: ["input"], properties: {input: {type: "string"}, inspect: {type: "boolean"}}};
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+created\n*** End Patch";
  const args = {input: editFirst ? patch : "another operation"};
  const message = {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id: "p", name, arguments: args}]};
  const card = {toolName: name, toolCallId: "p", args};
  const details = {patch: "--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-a\n+b"};
  const content = [{type: "text", text: "first"}, {type: "text", text: "second"}];
  history.finalize(message, message, new Map(), new Map([[name, parameters]]));
  history.bind(card, {lastMessage: message});
  history.execution(card, {isError: false, details, content});
  const read = () => summaryOf(name, history.prepare([{type: "message", message}]).observation(card)!);
  details.patch = "detached";
  content.length = 0;
  for (const edit of [editFirst, !editFirst, editFirst]) {
    args.input = edit ? patch : "another operation";
    const value = read();
    if (edit) {
      expect(value.operation).toBe("edit");
      expect(value.metrics.applied).toEqual({kind: "known", value: {added: 1, removed: 1}});
    } else {
      expect(value.operation).toBeUndefined();
      expect(value.output).toEqual({kind: "text", lines: 2});
    }
  }
});

it("captures a one-time result before a late mount and rechecks only the active replacement", () => {
  const history = new CallHistory(), input = {path: "notes"};
  const parameters = {type: "object", properties: {path: {type: "string"}, offset: {type: "number"}, limit: {type: "number"}}, required: ["path"]};
  const call = {type: "toolCall", id: "file", name: "read", arguments: input};
  const assistant = {role: "assistant", stopReason: "toolUse", content: [call]};
  const row = {toolName: "read", toolCallId: "file", args: input};
  history.finalize(assistant, assistant, new Map(), new Map([["read", parameters]]));
  const block = {type: "text", text: "one\ntwo"};
  const result = {isError: false, content: [block], durationMs: 0};
  const decode = vi.spyOn(readBody, "readReport"), expired = vi.fn(() => { throw Error("detached reply"); });
  const summary = () => summaryOf("read", readCall(history, row)!);
  try {
    history.execution(row, result);
    expect(decode).toHaveBeenCalledOnce();
    history.closeTurn();
    Object.defineProperty(result, "isError", {get: expired});
    Object.defineProperty(block, "text", {get: expired});
    history.bind(row);
    for (let i = 0; i < 3; i++) expect(summary()).toMatchObject({status: "ok", durationMs: 0,
      metrics: {read: {kind: "known", value: {lines: 2}}}});
    expect(expired).not.toHaveBeenCalled();
    expect(decode).toHaveBeenCalledOnce();
  } finally { decode.mockRestore(); }
  const reply = {role: "toolResult", toolName: "read", toolCallId: "file", isError: false, content: [{type: "text", text: ""}]};
  const path = [{type: "message", message: assistant}, {type: "message", message: reply}];
  const replacement = history.prepare(path).observation(row)!;
  expect(summaryOf("read", replacement).metrics.read).toMatchObject({kind: "known", value: {lines: 0}});
  Object.defineProperty(reply, "details", {get() { throw Error("unknown truncation"); }, configurable: true});
  expect(summary()).toMatchObject({status: "ok", body: "present", metrics: {read: {kind: "unavailable"}}});
  Reflect.deleteProperty(reply, "details");
  expect(summary().metrics.read).toMatchObject({kind: "known", value: {lines: 0}});
  Object.defineProperty(reply, "content", {get() { throw Error("unreadable"); }, configurable: true});
  expect(summary()).toMatchObject({status: "ok", body: "unknown", metrics: {read: {kind: "unavailable"}}});
  Reflect.deleteProperty(reply, "content");
  expect(summary()).toMatchObject({status: "ok", body: "absent", metrics: {read: {kind: "unavailable"}}});
  expect(expired).not.toHaveBeenCalled();
});

it.each(["interruption", "parse error", "unknown"])("withholds a streaming preview when the active record establishes %s", reason => {
  const history = new CallHistory(), stream = message(), row = card(stream.content[0]);
  history.start(stream, new Map([["bash", launcher]]));
  history.bind(row);
  expect(readCall(history, row)?.provisional).toEqual(args());
  if (reason === "interruption") stream.stopReason = "aborted";
  if (reason === "parse error") Object.assign(stream.content[0]!, {argumentsError: "bad input"});
  if (reason === "unknown") Object.defineProperty(stream.content[0]!, "arguments", {get() { throw Error("unknown"); }});
  const observed = history.prepare([{type: "message", message: stream}]).observation(row);
  expect(observed).toMatchObject({request: undefined, provisional: undefined});
});

it("does not revive an older execution event after a saved reply was appended and withdrawn before the first mount", () => {
  const history = new CallHistory(), assistant = message(), row = card(assistant.content[0]), reply = result(true);
  history.finalize(assistant, assistant, new Map(), new Map([["bash", launcher]]));
  history.execution(row, {isError: false});
  const request = {type: "message", message: assistant};
  history.prepare([request]);
  history.prepare([request, reply]);
  reply.message.toolCallId = "other";
  history.bind(row);
  expect(readCall(history, row)).toMatchObject({reports: {closed: true}, result: undefined});
});

it.each(["details", "structuredContent"])("does not assume agreement with an unreadable %s channel", channel => {
  const history = new CallHistory(), name = "write_stdin", id = "poll";
  const parameters = {type: "object", properties: {session_id: {type: "number"}, chars: {type: "string"}}, required: ["session_id"]};
  const input = {session_id: 0}, row = {toolCallId: id, toolName: name, args: input};
  const assistant = {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", name, id, arguments: input}]};
  history.finalize(assistant, assistant, new Map(), new Map([[name, parameters]]));
  const receipt = {session_id: 0, output: "", wall_time_seconds: 0, exit_code: 0};
  const reply = {role: "toolResult", toolCallId: id, toolName: name, isError: false, details: receipt, structuredContent: receipt};
  const failed = vi.fn(() => { throw Error("unreadable report"); });
  Object.defineProperty(reply, channel, {get: failed, configurable: true});
  history.execution(row, reply);
  history.bind(row);
  const unknown = {status: "ok", operation: "check-output", shell: {exitCode: undefined, receipt: undefined}};
  expect(summaryOf(name, readCall(history, row)!)).toMatchObject(unknown);
  expect(failed).toHaveBeenCalledOnce();
  const entries = [{type: "message", message: assistant}, {type: "message", message: reply}];
  expect(summaryOf(name, history.prepare(entries).observation(row)!)).toMatchObject(unknown);
  expect(failed).toHaveBeenCalledTimes(2);
  Reflect.deleteProperty(reply, channel);
  expect(summaryOf(name, readCall(history, row)!).shell).toEqual({exitCode: 0, receipt: "No new output"});
});
