import { Effect, Schema } from "effect";
import type { EventName, EventRequest } from "./events/index.ts";
import type { InputValue } from "./events/inputs.ts";
import { CommitId, GitComparison, isZeroCommit } from "./git-comparison.ts";
import { type Assumption, admitAssumptions } from "./plan-assume.ts";
import { type GithubActionsPlanError, type PlanErrorReason, planError } from "./plan-errors.ts";
import { type JsonValue, parseJson, payloadInputs, payloadText, readPayload } from "./plan-payload.ts";
import { type PlanWorkflowsOptions, decodePlanWorkflowsOptions } from "./plan-schema.ts";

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
  readonly headRef?: string;
  readonly payload?: Readonly<Record<string, JsonValue>>;
  readonly comparison?: GitComparison;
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

/**
 * The event's own flags, checked before anything else runs. `diff` says a git comparison supplies
 * the changed files, so the CLI can refuse a misplaced `--diff` before it reads git.
 */
const admitEventFlags = Effect.fnUntraced(function* (options: PlanWorkflowsOptions, diff: boolean) {
  const event = options.event;
  for (const option of eventOptions)
    if (options[option] !== undefined && !applicable[event].includes(option))
      return yield* fail("flag-not-applicable", { flag: flagNames[option] });
  const comparison = options.gitComparison;
  if (diff && event !== "pull_request" && event !== "push")
    return yield* fail("flag-not-applicable", { flag: "--diff" });
  if (comparison !== undefined && event !== ("before" in comparison ? "push" : "pull_request"))
    return yield* fail("flag-not-applicable", { flag: "--diff" });
  const sources = [diff, options.changedFiles !== undefined, options.noChangedFiles === true];
  if (sources.filter(Boolean).length > 1) return yield* fail("conflicting-changed-files");
  if (options.changedFiles?.length === 0) return yield* fail("empty-changed-files");
});

const PushMetadata = Schema.Struct({
  before: Schema.optionalKey(CommitId),
  after: Schema.optionalKey(CommitId),
  created: Schema.optionalKey(Schema.Boolean),
  deleted: Schema.optionalKey(Schema.Boolean),
  forced: Schema.optionalKey(Schema.Boolean),
});
const pullRef = Schema.Struct({ ref: Schema.optionalKey(Schema.NonEmptyString) });
const validPullRequest = Schema.is(
  Schema.Struct({
    action: Schema.optionalKey(Schema.NonEmptyString),
    pull_request: Schema.optionalKey(
      Schema.Struct({
        base: Schema.optionalKey(pullRef),
        head: Schema.optionalKey(pullRef),
      }),
    ),
  }),
);
const validPush = Schema.is(PushMetadata);
const validComparison = Schema.is(GitComparison);

/** Resolve the ref once, including payload-only tags, before the CLI reads git. */
export const preparePlan = Effect.fnUntraced(function* (input: unknown, diff = false) {
  const options = yield* decodePlanWorkflowsOptions(input);
  const { event } = options;
  const comparing = diff || options.gitComparison !== undefined;
  yield* admitEventFlags(options, comparing);
  if (options.activity === "") return yield* fail("invalid-options");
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
  if (event === "push" && payload !== undefined) {
    if (!validPush(payload)) return yield* fail("event-payload-invalid");
    if (payload.deleted || (payload.after !== undefined && isZeroCommit(payload.after)))
      return yield* fail("push-deletion-unsupported");
    const newBranch = payload.before !== undefined && isZeroCommit(payload.before);
    if (comparing && (payload.created || newBranch)) return yield* fail("event-payload-conflict");
    if (payload.before !== undefined && payload.created !== undefined && payload.created !== newBranch)
      return yield* fail("event-payload-invalid");
  }
  return { options, payload, ref };
});

export type PreparedPlan = Effect.Success<ReturnType<typeof preparePlan>>;

export const admitPlanRequest = Effect.fn("GithubActions.admitPlanRequest")(function* (
  { options, payload, ref }: PreparedPlan,
  localComparison?: GitComparison,
) {
  // Library comparisons were decoded with the options. The CLI has just read its own.
  if (localComparison !== undefined && !validComparison(localComparison))
    return yield* fail("invalid-options");
  const comparison = localComparison ?? options.gitComparison;
  const { event } = options;
  const pullRequest = event === "pull_request";
  const pr = pullRequest ? payload : undefined;
  if (pr !== undefined && !validPullRequest(pr)) return yield* fail("event-payload-invalid");
  const headRef = pr?.pull_request?.head?.ref;
  const payloadBase = pr?.pull_request?.base?.ref;
  // Git facts may stand in for a missing fact or a --base-ref what-if, never contradict the payload.
  const pathFilters = comparison && "pathFilters" in comparison ? comparison.pathFilters : undefined;
  const target = comparison && "base" in comparison ? comparison.base.branch : undefined;
  if (comparison !== undefined) {
    if ("before" in comparison) {
      yield* agree(comparison.before.commit, yield* payloadText(payload, "before"));
      yield* agree(comparison.head, yield* payloadText(payload, "after"));
      if (pathFilters === "tag" && !ref?.startsWith("refs/tags/")) return yield* fail("invalid-options");
    } else {
      yield* agree(target, payloadBase);
      yield* agree(comparison.head, yield* payloadText(payload, "pull_request", "head", "sha"));
    }
  }
  const baseRef = (yield* agree(options.baseRef, payloadBase)) ?? target;
  if (pullRequest && (baseRef === undefined || baseRef.length === 0)) return yield* fail("base-ref-required");
  const activity = pullRequest ? ((yield* agree(options.activity, pr?.action)) ?? "opened") : undefined;
  const schedule = yield* agree(
    options.schedule,
    event === "schedule" ? yield* payloadText(payload, "schedule") : undefined,
  );
  const files = comparison && "changedFiles" in comparison ? comparison.changedFiles : undefined;
  const changedFiles = options.noChangedFiles === true ? [] : (options.changedFiles ?? files);
  const request: EventRequest = {
    name: event,
    ...(ref === undefined ? {} : { ref }),
    ...(baseRef === undefined ? {} : { baseRef }),
    ...(activity === undefined ? {} : { activity }),
    ...(pathFilters === "always-run" ? { pathFilters } : {}),
    ...(changedFiles === undefined ? {} : { changedFiles }),
    ...(schedule === undefined ? {} : { schedule }),
  };
  const accepted: AdmittedRequest = {
    root: options.root,
    ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
    mode: payload === undefined ? "simulated" : "supplied",
    event: request,
    ...(headRef === undefined ? {} : { headRef }),
    ...(payload === undefined ? {} : { payload }),
    ...(comparison === undefined ? {} : { comparison }),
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
