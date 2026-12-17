import { expect, it } from "vitest";
import { progress } from "../src/tool-phase.js";

it.each([
  [{}, "unconfirmed", "unknown"],
  [{activity: "pending"}, "pending", "running"],
  [{activity: "running"}, "running", "running"],
  [{closed: true, activity: "running"}, "settled", "unknown"],
  [{closed: true, ending: "ok"}, "settled", "ok"],
  [{activity: "running", ending: "error"}, "settled", "error"],
  [{ending: "cancelled"}, "settled", "cancelled"],
] as const)("settles attributable reports %j before any progress", (reports, phase, status) => {
  expect(progress(reports)).toEqual({phase, status});
});
