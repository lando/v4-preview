import { CONTAINER_HELPER_SCHEDULER_EXECUTABLE } from "@lando/container-runtime/container-helper";
import { sha256Hex } from "@lando/sdk/digest";
import { CommandSpec } from "@lando/sdk/schema";
import { Option, Schema } from "effect";

/** Byte bounds the planner enforces so the sidecar's process always fits one exec. */
export const SCHEDULE_JOB_JSON_MAX_BYTES = 100_000;
export const SCHEDULE_ARGV_MAX_BYTES = 1_000_000;

const STATE_DIGEST_LENGTH = 16;

/** One job as the scheduler receives it, in a `--job` argument. */
export const SchedulerJob = Schema.Struct({
  name: Schema.String,
  schedule: Schema.String,
  run: CommandSpec,
  overlap: Schema.Literals(["skip", "allow"]),
});
export type SchedulerJob = typeof SchedulerJob.Type;

/** The sidecar's job table: what `schedule-serve` runs. */
export interface ScheduleServeTable {
  readonly state: string;
  readonly zone: string;
  readonly jobs: ReadonlyArray<SchedulerJob>;
}

/**
 * The scheduler's state directory. A clone shares its parent's mounts, so
 * `/tmp` can be shared by several sidecars and apps; the digest of the app root,
 * sidecar name, and the process owner keeps their directories apart. A changed
 * process user therefore gets fresh state, and the scheduler's claim lock still
 * refuses a second scheduler or a directory owned by another user.
 */
export const scheduleStatePath = (appRoot: string, sidecar: string, owner: string): string =>
  `/tmp/lando-schedule-${sha256Hex(`${appRoot}\0${sidecar}\0${owner}`).slice(0, STATE_DIGEST_LENGTH)}`;

/** The declared process owner a sidecar's state directory is keyed by. */
export const scheduleStateOwner = (jobUser: string | undefined, parentUser: string | undefined): string =>
  jobUser ?? parentUser ?? "default";

export const scheduleStatusRecordPath = (state: string): string => `${state}/status.json`;

/** Key order is fixed so one table always yields one argv. */
export const schedulerJobJson = (job: SchedulerJob): string =>
  JSON.stringify({ name: job.name, schedule: job.schedule, run: job.run, overlap: job.overlap });

export const scheduleServeArgv = (table: ScheduleServeTable): ReadonlyArray<string> => [
  CONTAINER_HELPER_SCHEDULER_EXECUTABLE,
  "schedule-serve",
  "--state",
  table.state,
  "--zone",
  table.zone,
  ...table.jobs.flatMap((job) => ["--job", schedulerJobJson(job)]),
];

/** Total bytes the kernel copies for an argv: each string plus its terminating NUL. */
export const argvBytes = (argv: ReadonlyArray<string>): number => {
  const encoder = new TextEncoder();
  return argv.reduce((total, arg) => total + encoder.encode(arg).byteLength + 1, 0);
};

const decodeJob = Schema.decodeUnknownOption(Schema.fromJsonString(SchedulerJob), {
  onExcessProperty: "error",
});

/**
 * The job table an applied sidecar runs, read back from its process argv.
 * Anything that is not exactly a `schedule-serve` argv, as an older Lando
 * applied it, has no table.
 */
export const parseScheduleServeArgv = (argv: unknown): ScheduleServeTable | undefined => {
  if (!Array.isArray(argv) || !argv.every((arg): arg is string => typeof arg === "string")) return undefined;
  const [executable, role, ...rest] = argv;
  if (executable !== CONTAINER_HELPER_SCHEDULER_EXECUTABLE || role !== "schedule-serve") return undefined;
  let state: string | undefined;
  let zone: string | undefined;
  const jobs: SchedulerJob[] = [];
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) return undefined;
    switch (flag) {
      case "--state":
        if (state !== undefined) return undefined;
        state = value;
        break;
      case "--zone":
        if (zone !== undefined) return undefined;
        zone = value;
        break;
      case "--job": {
        const job = decodeJob(value);
        if (Option.isNone(job)) return undefined;
        jobs.push(job.value);
        break;
      }
      default:
        return undefined;
    }
  }
  return state === undefined || zone === undefined ? undefined : { state, zone, jobs };
};

/**
 * A manual run: the client asks the scheduler at `state` to admit `job`, then
 * runs `run` itself. A string `run` is a shell script, as on the timer.
 */
export const scheduleRunArgv = (input: {
  readonly state: string;
  readonly job: string;
  readonly run: CommandSpec;
}): ReadonlyArray<string> => [
  CONTAINER_HELPER_SCHEDULER_EXECUTABLE,
  "schedule-run",
  "--state",
  input.state,
  "--job",
  input.job,
  "--",
  ...(typeof input.run === "string" ? ["sh", "-c", input.run] : input.run),
];
