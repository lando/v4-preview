import * as data from "@actions/expressions/data/index";
import type { FunctionDefinition } from "@actions/expressions/funcs/info";
import { ExpressionLimit, UnavailableContext } from "../language/errors.ts";
import { expressionDataFromUnknownSync } from "../language/expressions.ts";

export const statuses = ["success", "failure", "cancelled", "skipped"] as const;
export type Status = (typeof statuses)[number];
export const isStatus = (value: string): value is Status => (statuses as readonly string[]).includes(value);
export interface StatusSnapshot {
  /**
   * Whether the workflow run was cancelled; a cancelled job does not cancel the run.
   * Absent while a running workflow could still be cancelled before the job is evaluated.
   */
  readonly cancelled?: boolean;
  readonly previousSteps: readonly { readonly outcome: Status; readonly conclusion: Status }[];
  /** Every transitive ancestor job; an absent result is not known. */
  readonly ancestorJobs: readonly { readonly result?: Status }[];
}
export const statusNames = ["always", "cancelled", "success", "failure"] as const;
/** Each status function's value; `undefined` when the known facts cannot decide it. */
export interface StatusValues {
  readonly cancelled: boolean | undefined;
  readonly success: boolean | undefined;
  readonly failure: boolean | undefined;
}

// `failure()` is true when any ancestor job failed and `success()` needs every ancestor
// to have succeeded, so one known result can decide either while others stay unknown.
const jobStatus = (snapshot: StatusSnapshot): StatusValues => {
  const results = snapshot.ancestorJobs.map((job) => job.result);
  const complete = results.every((result) => result !== undefined);
  const refuted = results.some((result) => result !== undefined && result !== "success");
  return {
    cancelled: snapshot.cancelled,
    failure: results.includes("failure") ? true : complete ? false : undefined,
    success:
      snapshot.cancelled === true || refuted
        ? false
        : complete && snapshot.cancelled === false
          ? true
          : undefined,
  };
};
const stepStatus = (snapshot: StatusSnapshot): StatusValues => {
  const failed = snapshot.previousSteps.some((step) => step.conclusion === "failure");
  const cancelledStep = snapshot.previousSteps.some((step) => step.conclusion === "cancelled");
  // An undecided cancellation can suppress a true result but cannot make a false one true.
  const active = snapshot.cancelled === undefined ? undefined : !snapshot.cancelled;
  return {
    cancelled: snapshot.cancelled,
    failure: failed && active,
    success: !failed && !cancelledStep && active,
  };
};
export const statusValues = (
  site: "job.if" | "step.if",
  snapshot: StatusSnapshot | undefined,
): StatusValues | undefined => {
  if (snapshot === undefined) return undefined;
  expressionDataFromUnknownSync(snapshot, { limits: { valueNodes: 20000 } });
  if (
    (snapshot.cancelled !== undefined && typeof snapshot.cancelled !== "boolean") ||
    !Array.isArray(snapshot.previousSteps) ||
    !Array.isArray(snapshot.ancestorJobs) ||
    snapshot.previousSteps.some((step) => !isStatus(step.outcome) || !isStatus(step.conclusion)) ||
    snapshot.ancestorJobs.some((job) => job.result !== undefined && !isStatus(job.result))
  )
    throw new ExpressionLimit();
  return site === "job.if" ? jobStatus(snapshot) : stepStatus(snapshot);
};
/** The status function names whose value the snapshot cannot decide. */
export const unknownStatusNames = (values: StatusValues | undefined): readonly string[] =>
  values === undefined
    ? ["success", "failure", "cancelled"]
    : (["success", "failure", "cancelled"] as const).filter((name) => values[name] === undefined);

export const statusFunctions = (
  site: "job.if" | "step.if",
  snapshot: StatusSnapshot | undefined,
): ReadonlyMap<string, FunctionDefinition> => {
  let values: StatusValues | undefined;
  return new Map(
    statusNames.map((name) => [
      name,
      {
        name,
        minArgs: 0,
        maxArgs: 0,
        call: () => {
          if (name === "always") return new data.BooleanData(true);
          values ??= statusValues(site, snapshot);
          const value = values?.[name];
          if (value === undefined) throw new UnavailableContext("job-status");
          return new data.BooleanData(value);
        },
      },
    ]),
  );
};
