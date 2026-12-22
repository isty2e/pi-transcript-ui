export type ToolPhase = "unconfirmed" | "pending" | "running" | "settled";

export type Ending = "ok" | "error" | "cancelled" | "unknown";

export function reportedEnding(isError: boolean | undefined) {
  return isError === true ? "error" : isError === false ? "ok" : undefined;
}

export interface Reports {
  readonly activity?: "pending" | "running" | undefined;
  readonly closed?: boolean;
  readonly ending?: Ending | undefined;
}

export function progress({activity, closed, ending}: Reports): {phase: ToolPhase; status: Ending | "running"} {
  if (ending || closed) return {phase: "settled", status: ending ?? "unknown"};
  return activity ? {phase: activity, status: "running"} : {phase: "unconfirmed", status: "unknown"};
}
