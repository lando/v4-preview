import { Effect } from "effect";
import type { EventName, EventRequest } from "./events/index.ts";
import type { InputValue } from "./events/inputs.ts";
import { type Assumption, admitAssumptions } from "./plan-assume.ts";
import { type GithubActionsPlanError, type PlanErrorReason, planError } from "./plan-errors.ts";
import { type JsonValue, parseJson, payloadInputs, payloadText, readPayload } from "./plan-payload.ts";
import type { PlanWorkflowsOptions } from "./plan-schema.ts";

export interface MatrixFilter {
  readonly axis: string;
  readonly raw: string;
  readonly value: JsonValue;
}
/** One normalized request. Workflow-specific checks (inputs, job, matrix) happen after reading. */
export interface AdmittedRequest {
  readonly root: string;
  readonly workflow?: string;
  readonly mode: "simulated" | "supplied";
  readonly event: EventRequest;
  readonly payload?: Readonly<Record<string, JsonValue>>;
  readonly inputs: ReadonlyMap<string, InputValue>;
  readonly vars: Readonly<Record<string, string>>;
  readonly job?: string;
  readonly matrix: readonly MatrixFilter[];
  readonly assumptions: readonly Assumption[];
}

const eventOptions = [
  "ref",
  "baseRef",
  "activity",
  "changedFiles",
  "noChangedFiles",
  "inputs",
  "schedule",
] as const;
type EventOption = (typeof eventOptions)[number];
const flagNames: Record<EventOption, string> = {
  ref: "--ref",
  baseRef: "--base-ref",
  activity: "--activity",
  changedFiles: "--changed-file",
  noChangedFiles: "--no-changed-files",
  inputs: "--input",
  schedule: "--schedule",
};
const applicable: Record<EventName, readonly EventOption[]> = {
  push: ["ref", "changedFiles", "noChangedFiles"],
  pull_request: ["baseRef", "activity", "changedFiles", "noChangedFiles"],
  workflow_dispatch: ["ref", "inputs"],
  workflow_call: ["inputs"],
  schedule: ["schedule"],
};
const fail = (reason: PlanErrorReason, details?: Parameters<typeof planError>[1]) =>
  Effect.fail(planError(reason, details));

const normalizeRef = (ref: string): string | undefined => {
  const full = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
  return /^refs\/(?:heads|tags)\/[^\s~^:?*[\\]+$/u.test(full) && !full.includes("..") ? full : undefined;
};
const name = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const pairs = (values: readonly string[]) =>
  values.map((text) => {
    const split = text.indexOf("=");
    return split < 1 ? undefined : { key: text.slice(0, split), value: text.slice(split + 1) };
  });
// A flag and the payload may both state a fact only when they agree.
const agree = <A>(
  flag: A | undefined,
  payload: A | undefined,
): Effect.Effect<A | undefined, GithubActionsPlanError> =>
  flag !== undefined && payload !== undefined && flag !== payload
    ? fail("event-payload-conflict")
    : Effect.succeed(flag ?? payload);
const admitInputs = Effect.fnUntraced(function* (values: readonly string[], payload: JsonValue | undefined) {
  const supplied = yield* payloadInputs(payload);
  const seen = new Set<string>();
  for (const pair of pairs(values)) {
    if (pair === undefined || !name.test(pair.key)) return yield* fail("invalid-input-flag");
    if (seen.has(pair.key)) return yield* fail("duplicate-input");
    seen.add(pair.key);
    const prior = supplied.get(pair.key);
    if (prior !== undefined && String(prior) !== pair.value) return yield* fail("event-payload-conflict");
    supplied.set(pair.key, pair.value);
  }
  return supplied;
});
const admitVars = Effect.fnUntraced(function* (values: readonly string[]) {
  const vars: Record<string, string> = Object.create(null);
  for (const pair of pairs(values)) {
    if (pair === undefined || !name.test(pair.key) || Object.hasOwn(vars, pair.key))
      return yield* fail("invalid-var-flag");
    vars[pair.key] = pair.value;
  }
  return vars;
});
const admitMatrix = Effect.fnUntraced(function* (values: readonly string[], job: string | undefined) {
  if (values.length > 0 && job === undefined) return yield* fail("matrix-requires-job");
  const filters: MatrixFilter[] = [];
  for (const pair of pairs(values)) {
    if (pair === undefined) return yield* fail("invalid-matrix-flag");
    filters.push({
      axis: pair.key,
      raw: pair.value,
      value: parseJson(pair.value, { valueBytes: 16 * 1024, valueNodes: 1000 }),
    });
  }
  return filters;
});

/** Normalize CLI or library options into one request; every invalid invocation fails here. */
export const admitPlanRequest = Effect.fn("GithubActions.admitPlanRequest")(function* (
  options: PlanWorkflowsOptions,
) {
  const event = options.event;
  for (const option of eventOptions)
    if (options[option] !== undefined && !applicable[event].includes(option))
      return yield* fail("flag-not-applicable", { flag: flagNames[option] });
  if (options.changedFiles !== undefined && options.noChangedFiles === true)
    return yield* fail("conflicting-changed-files");
  if (options.changedFiles?.length === 0) return yield* fail("empty-changed-files");
  if ((event === "workflow_dispatch" || event === "workflow_call") && options.workflow === undefined)
    return yield* fail("workflow-required");
  const payload = options.eventPath === undefined ? undefined : yield* readPayload(options.eventPath);
  const flagRef = options.ref === undefined ? undefined : normalizeRef(options.ref);
  if (options.ref !== undefined && flagRef === undefined) return yield* fail("invalid-ref");
  const payloadRef =
    event === "push" || event === "workflow_dispatch" ? yield* payloadText(payload, "ref") : undefined;
  const normalizedPayloadRef = payloadRef === undefined ? undefined : normalizeRef(payloadRef);
  if (payloadRef !== undefined && normalizedPayloadRef === undefined)
    return yield* fail("event-payload-invalid");
  const ref = yield* agree(flagRef, normalizedPayloadRef);
  if (event === "push" && ref === undefined) return yield* fail("ref-required");
  const pullRequest = event === "pull_request";
  const baseRef = yield* agree(
    options.baseRef,
    pullRequest ? yield* payloadText(payload, "pull_request", "base", "ref") : undefined,
  );
  if (pullRequest && (baseRef === undefined || baseRef.length === 0)) return yield* fail("base-ref-required");
  const activity = pullRequest
    ? ((yield* agree(options.activity, yield* payloadText(payload, "action"))) ?? "opened")
    : undefined;
  const schedule = yield* agree(
    options.schedule,
    event === "schedule" ? yield* payloadText(payload, "schedule") : undefined,
  );
  const changedFiles = options.noChangedFiles === true ? [] : options.changedFiles;
  const request: EventRequest = {
    name: event,
    ...(ref === undefined ? {} : { ref }),
    ...(baseRef === undefined ? {} : { baseRef }),
    ...(activity === undefined ? {} : { activity }),
    ...(changedFiles === undefined ? {} : { changedFiles }),
    ...(schedule === undefined ? {} : { schedule }),
  };
  const accepted: AdmittedRequest = {
    root: options.root,
    ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
    mode: payload === undefined ? "simulated" : "supplied",
    event: request,
    ...(payload === undefined ? {} : { payload }),
    inputs: yield* admitInputs(options.inputs ?? [], event === "workflow_dispatch" ? payload : undefined),
    vars: yield* admitVars(options.vars ?? []),
    ...(options.job === undefined ? {} : { job: options.job }),
    matrix: yield* admitMatrix(options.matrix ?? [], options.job),
    assumptions: yield* admitAssumptions(options.assume ?? [], {
      event,
      workflow: options.workflow !== undefined,
    }),
  };
  return accepted;
});
