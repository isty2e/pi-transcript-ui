import { expect, it } from "vitest";
import { CodeActivityCapture, readCodeActivity } from "../src/codemode/activity.js";

const chunk = (text: string) => ({type: "text", text});
const call = (id: string, path: string) => ({id, name: "read", status: "ok", arguments: {path}});
const delivery = (calls: {id: string; name: string; status: string; arguments: Record<string, string>}[] = [call("code/1", "old.txt")]) => ({
  content: [chunk("Script completed")], isError: false,
  details: {calls: calls.map(({id, name}) => ({id, name, status: "ok"}))},
  nestedCalls: {complete: true, calls},
});

it("does not lend an observed result to a replacement delivery or a reused call ID", () => {
  const source = delivery();
  const capture = new CodeActivityCapture("code");
  capture.start("code", "code/1", "read", {path: "old.txt"}, "/fixture");
  capture.end("code", "code/1", "read", {content: [chunk("old result")]}, false);
  capture.finish(source, false);
  capture.publish(source);

  const read = (result: typeof source) => readCodeActivity("code", true, result, capture)?.rows;
  expect(read(source)?.[0]?.input?.result.content).toEqual([chunk("old result")]);
  const replaced = {...source, nestedCalls: {...source.nestedCalls}};
  expect(read(replaced)?.[0]?.record.name).toBe("read");
  expect(read(replaced)?.[0]?.input).toBeUndefined();

  capture.revoke();
  const reused = read(delivery([call("code/1", "new.txt")]));
  expect(reused?.[0]?.args).toEqual({path: "new.txt"});
  expect(reused?.[0]?.input).toBeUndefined();
});

it("requires known membership and keeps recorded order when only arguments were omitted", () => {
  const source = delivery([call("code/1", "first.txt"), call("code/2", "second.txt")]);
  const incomplete = {...source,
    nestedCalls: {complete: false, calls: [{id: "code/1", name: "read", status: "ok", argumentsBytes: 9000}, source.nestedCalls.calls[1]]}};
  expect(readCodeActivity("code", true, incomplete, undefined)?.rows.map(row => row.record.id)).toEqual(["code/1", "code/2"]);

  expect(readCodeActivity("code", true, {...incomplete, nestedCalls: {...incomplete.nestedCalls, calls: incomplete.nestedCalls.calls.slice(0, 1)}},
    undefined)).toBeUndefined();
  expect(readCodeActivity("code", true, {...source, details: {...source.details, deliveryPending: true}}, undefined)).toBeUndefined();
});

it("does not assume that a saved ordinary call accepting code was an exec cell", () => {
  const source = delivery([
    {...call("code/1", "first.txt"), name: "python", arguments: {path: "first.txt", code: "print(1)"}},
    {...call("code/2", "second.txt"), name: "exec", arguments: {path: "second.txt", code: "text(1)"}},
  ]);
  expect(readCodeActivity("code", true, source, undefined)?.rows).toMatchObject([
    {record: {name: "python", status: "ok"}, groupingBoundary: false},
    {record: {name: "exec", status: "running"}, groupingBoundary: false},
  ]);
});
