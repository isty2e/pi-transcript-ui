import { CallHistory, CallPass } from "../../src/transcript/calls.js";
import type { NativeToolComponent } from "../../src/wiring.js";

export function withPurpose(purpose: string | {text: string | undefined}) {
  const calls = new CallHistory();
  // The declaration belongs to the accepted attempt, not later registry edits.
  const attempts = new WeakMap<object, {occurrence: symbol; parameters: unknown}>();
  calls.prepare = () => new CallPass(card => {
    const {toolDefinition, result, isPartial, args} = card as NativeToolComponent;
    if (!attempts.has(card)) attempts.set(card, {occurrence: Symbol(), parameters: structuredClone(toolDefinition?.parameters)});
    const {occurrence, parameters} = attempts.get(card)!;
    return {parameters, submitted: undefined, read: () => ({
      occurrence, parameters, request: {args, source: "recorded", complete: true}, result,
      purpose: typeof purpose === "string" ? purpose : purpose.text, provisional: undefined,
      reports: isPartial ? {activity: "running"} : result ? {ending: result.isError ? "error" : "ok"} : {activity: "pending"},
    })};
  }, () => true);
  return {calls, intentPolicy: {enabled: true, maxLength: 48, language: "auto" as const}};
}
