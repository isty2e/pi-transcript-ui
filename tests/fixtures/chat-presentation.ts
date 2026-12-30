import { vi } from "vitest";
import * as adapter from "../../src/transcript/native-chat.js";

type Presentation = Parameters<ReturnType<typeof adapter.captureChat>["install"]>[0];

// Capture Pi's installed boundary so tests can measure without publishing a draw.
export function nextPresentation(): () => Presentation {
  const capture = adapter.captureChat;
  let host: Presentation;
  vi.spyOn(adapter, "captureChat").mockImplementationOnce((...args) => {
    const chat = capture(...args), install = chat.install;
    chat.install = (view, watch) => { host = view; install(view, watch); };
    return chat;
  });
  return () => host;
}
