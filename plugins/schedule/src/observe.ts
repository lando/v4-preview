import { realpath } from "node:fs/promises";
import { enginePlacementMismatch } from "@lando/sdk/engine-placement";
import { SERVICE_COPY_CONTAINER_IDENTITY_CHANGED } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlanBase,
  PortablePath,
  ServiceName,
  type ServiceRunObservation,
  mountTargetCovers,
} from "@lando/sdk/schema";
import { type ExecTarget, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option, Predicate, Result, Stream } from "effect";

import { type AppliedSchedule, appliedSchedule } from "./applied.ts";
import type { ResolvedScheduleJob } from "./jobs.ts";
import { scheduleStatusRecordPath } from "./scheduler-argv.ts";
import type { ScheduleSchedulerView } from "./schemas.ts";
import {
  type ScheduleStatusRecord,
  decodeScheduleStatusRecord,
  settleStoppedRecord,
} from "./status-record.ts";

// Each step of one sidecar's observation has its own bound, so a wedged engine
// cannot hang the list, and a slow history read never hides the state the
// inspection already proved. A few sidecars are observed at once.
const INSPECTION_BUDGET = "5 seconds";
const HISTORY_BUDGET = "10 seconds";
const SIDECAR_OBSERVATION_CONCURRENCY = 4;
const START_REMEDIATION = "Run `lando start` to start the scheduler again.";
// Engine-owned extension key that marks a scratch app's plan, which shares a root with the user app.
const SCRATCH_EXTENSION_KEY = "@lando/core/scratch";

export interface SidecarObservation {
  readonly scheduler: ScheduleSchedulerView;
  readonly record?: ScheduleStatusRecord;
}

export type ScheduleObservation =
  | { readonly kind: "not-started" }
  | { readonly kind: "unavailable"; readonly scheduler: ScheduleSchedulerView }
  | {
      readonly kind: "applied";
      readonly plan: AppPlanBase;
      readonly sidecars: ReadonlyMap<string, SidecarObservation>;
    };

const unavailable = (detail: string, remediation?: string): ScheduleSchedulerView => ({
  state: "unavailable",
  detail,
  ...(remediation === undefined ? {} : { remediation }),
});

type RecordRead =
  | { readonly kind: "read"; readonly record: ScheduleStatusRecord }
  | { readonly kind: "none" }
  | { readonly kind: "unread"; readonly detail: string };

// The engine answers a copy of a path that does not exist with HTTP 404, which the
// transport keeps as `details.status`. A bound copy whose container is gone also
// saw a 404, but marks it with `details.reason`: that sidecar's history was not
// read, which is not the same as having none.
const recordFileMissing = (error: unknown): boolean =>
  Predicate.hasProperty(error, "details") &&
  Predicate.isObject(error.details) &&
  Predicate.hasProperty(error.details, "status") &&
  error.details.status === 404 &&
  !(
    Predicate.hasProperty(error.details, "reason") &&
    error.details.reason === SERVICE_COPY_CONTAINER_IDENTITY_CHANGED
  );

/**
 * One copy of the record out of the inspected container, running or stopped.
 * A scheduler that never started has written no record yet: no history, not
 * an error. A running scheduler's record is current; a stopped one's runs in
 * progress lost their processes.
 */
const readRecord = (
  provider: RuntimeProviderShape,
  target: ExecTarget,
  input: { readonly state: string; readonly running: boolean },
) =>
  Effect.scoped(
    provider
      .copyFromService(target, { sourcePath: PortablePath.make(scheduleStatusRecordPath(input.state)) })
      .pipe(Stream.decodeText, Stream.mkString),
  ).pipe(
    Effect.catchIf(recordFileMissing, () => Effect.succeed("")),
    Effect.map((text): RecordRead => {
      if (text.length === 0) return { kind: "none" };
      const record = decodeScheduleStatusRecord(text);
      if (record === undefined)
        return { kind: "unread", detail: "The scheduler's run record could not be read." };
      return { kind: "read", record: input.running ? record : settleStoppedRecord(record) };
    }),
  );

/**
 * The scheduler state one inspection shows, and whether its container holds a
 * record to read: a running or stopped container does; none, or one the engine
 * is changing, does not.
 */
const schedulerFromRun = (
  run: ServiceRunObservation,
): { readonly view: ScheduleSchedulerView; readonly readable: boolean } => {
  switch (run.status) {
    case "running":
      return { view: { state: "running" }, readable: true };
    case "paused":
    case "restarting":
    case "removing":
    case "unknown":
      return { view: { state: run.status }, readable: false };
    case "exited":
      return {
        view: {
          state: "exited",
          ...(run.exitCode === undefined ? {} : { exitCode: run.exitCode }),
          remediation: START_REMEDIATION,
        },
        readable: true,
      };
    case "created":
    case "dead":
      return { view: { state: run.status, remediation: START_REMEDIATION }, readable: true };
    case "absent":
      return { view: { state: "absent", remediation: START_REMEDIATION }, readable: false };
  }
};

/** A tmpfs is private to the container's mount namespace, so the engine's copy-out cannot see into it. */
const tmpfsHolding = (plan: AppPlanBase, sidecar: string, state: string): string | undefined =>
  plan.services[ServiceName.make(sidecar)]?.mounts.find(
    (mount) => mount.type === "tmpfs" && mountTargetCovers(mount.target, state),
  )?.target;

const observeSidecar = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlanBase,
  sidecar: string,
  applied: AppliedSchedule,
) {
  const target = { app: plan.id, service: ServiceName.make(sidecar), plan };
  const inspected = yield* Effect.result(provider.inspect(target)).pipe(
    Effect.timeoutOption(INSPECTION_BUDGET),
  );
  if (Option.isNone(inspected))
    return {
      scheduler: unavailable(`The container engine did not report the sidecar within ${INSPECTION_BUDGET}.`),
    };
  if (Result.isFailure(inspected.value)) return { scheduler: unavailable(inspected.value.failure.message) };
  const info = inspected.value.success;
  const { view: scheduler, readable } = schedulerFromRun(info);
  // A sidecar an older Lando applied keeps its record elsewhere; its jobs all need a restart anyway.
  if (!readable || applied.kind !== "applied") return { scheduler };
  const tmpfs = tmpfsHolding(plan, sidecar, applied.state);
  if (tmpfs !== undefined)
    return {
      scheduler: {
        ...scheduler,
        detail: `Run history unavailable: the sidecar keeps it on the tmpfs mounted at ${tmpfs}, which Lando cannot read from outside the container.`,
      },
    };
  if (info.containerId === undefined)
    return {
      scheduler: { ...scheduler, detail: "Run history unavailable: the engine reported no container id." },
    };
  const read = yield* Effect.result(
    readRecord(
      provider,
      { ...target, expectedContainerId: info.containerId },
      { state: applied.state, running: info.status === "running" },
    ),
  ).pipe(Effect.timeoutOption(HISTORY_BUDGET));
  if (Option.isNone(read))
    return {
      scheduler: {
        ...scheduler,
        detail: `Run history unavailable: the sidecar did not answer within ${HISTORY_BUDGET}.`,
      },
    };
  if (Result.isFailure(read.value))
    return { scheduler: { ...scheduler, detail: `Run history unavailable: ${read.value.failure.message}` } };
  const outcome = read.value.success;
  switch (outcome.kind) {
    case "read":
      return { scheduler, record: outcome.record };
    case "none":
      return { scheduler };
    case "unread":
      return { scheduler: { ...scheduler, detail: outcome.detail } };
  }
});

const canonicalRoot = (root: string) =>
  Effect.tryPromise(() => realpath(root)).pipe(
    Effect.catch(() => Effect.succeed(root)),
    Effect.map((path) => AbsolutePath.make(path)),
  );

/**
 * Best-effort, read-only observation of the sidecars that run `jobs`. It reads
 * applied plans from the filesystem, never starts a runtime, and turns every
 * provider failure into an `unavailable` scheduler state, so the list never
 * fails because of it. Interruption is not caught.
 */
export const observeSchedules = Effect.fn("Schedule.observe")(function* (input: {
  readonly appRoot: string;
  readonly appName: string | undefined;
  readonly jobs: ReadonlyArray<ResolvedScheduleJob>;
}) {
  const registry = yield* RuntimeProviderRegistry;
  const root = yield* canonicalRoot(input.appRoot);
  const plans = yield* Effect.result(registry.appliedPlansFor(root));
  if (Result.isFailure(plans))
    return {
      kind: "unavailable",
      scheduler: unavailable(plans.failure.message, plans.failure.remediation),
    } satisfies ScheduleObservation;
  const userPlans = plans.success.filter((plan) => !Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY));
  const candidates =
    userPlans.length > 1 && input.appName !== undefined
      ? userPlans.filter((plan) => plan.name === input.appName)
      : userPlans;
  const plan = candidates[0];
  if (plan === undefined) return { kind: "not-started" } satisfies ScheduleObservation;
  if (candidates.length > 1)
    return {
      kind: "unavailable",
      scheduler: unavailable("More than one applied plan matches this app."),
    } satisfies ScheduleObservation;
  const sidecars = new Map(
    input.jobs.flatMap((job) => {
      const applied = appliedSchedule(plan, job);
      return applied.kind === "missing" ? [] : [[job.sidecar, applied] as const];
    }),
  );
  // The applied plan alone says whether each job is current, so a provider that
  // cannot be reached still leaves the plan to compare against.
  const unobserved = (scheduler: ScheduleSchedulerView) =>
    ({
      kind: "applied",
      plan,
      sidecars: new Map([...sidecars.keys()].map((sidecar) => [sidecar, { scheduler }])),
    }) satisfies ScheduleObservation;
  const selected = yield* Effect.result(registry.select(plan));
  if (Result.isFailure(selected))
    return unobserved(unavailable(selected.failure.message, selected.failure.remediation));
  const provider = selected.success;
  const mismatch = enginePlacementMismatch({ provider, kind: "user", records: [plan] });
  if (mismatch !== undefined) return unobserved(unavailable(mismatch.message, mismatch.remediation));
  const observed = yield* Effect.forEach(
    sidecars,
    ([sidecar, applied]) =>
      observeSidecar(provider, plan, sidecar, applied).pipe(
        Effect.map((observation): readonly [string, SidecarObservation] => [sidecar, observation]),
      ),
    { concurrency: SIDECAR_OBSERVATION_CONCURRENCY },
  );
  return { kind: "applied", plan, sidecars: new Map(observed) } satisfies ScheduleObservation;
});
