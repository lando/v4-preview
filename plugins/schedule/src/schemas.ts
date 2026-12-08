import { CommandSpec } from "@lando/sdk/schema";
import { Schema } from "effect";

import { ScheduleLastRun, ScheduleRunningRun, ScheduleSkips } from "./status-record.ts";

export const ScheduleSchedulerView = Schema.Struct({
  state: Schema.Literals([
    "not-started",
    "not-applied",
    "unavailable",
    "running",
    "exited",
    "absent",
    "created",
    "paused",
    "restarting",
    "dead",
    "removing",
    "unknown",
  ]).annotate({
    description:
      "`not-started` when the app has no applied plan, `not-applied` when the applied plan has no sidecar for the job, `unavailable` when Lando could not observe the sidecar, otherwise the sidecar container's state.",
  }),
  exitCode: Schema.optionalKey(Schema.Number).annotate({
    description: "The scheduler's exit code, when it exited.",
  }),
  detail: Schema.optionalKey(Schema.String).annotate({
    description: "Why the state or the run history could not be observed.",
  }),
  remediation: Schema.optionalKey(Schema.String).annotate({
    description: "What to run when the scheduler is not running the job.",
  }),
});
export type ScheduleSchedulerView = typeof ScheduleSchedulerView.Type;

export const ScheduleListedJob = Schema.Struct({
  service: Schema.String,
  name: Schema.String,
  every: Schema.String,
  run: CommandSpec,
  overlap: Schema.Literals(["skip", "allow"]).annotate({
    description: "Whether a run that comes due while an earlier run is going is skipped or started.",
  }),
  user: Schema.optionalKey(Schema.String),
  timezone: Schema.String,
  sidecar: Schema.String,
  nextRun: Schema.optionalKey(Schema.String).annotate({
    description:
      "UTC RFC 3339 time of the next timed run: the running scheduler's own due time when it runs the job as the Landofile declares it, otherwise Lando's projection from the Landofile; absent when the schedule has no future run.",
  }),
  applied: Schema.optionalKey(Schema.Literals(["current", "pending-restart"])).annotate({
    description:
      "Whether the running schedule matches the Landofile's definition of the job; absent when the app has no applied plan to compare.",
  }),
  scheduler: ScheduleSchedulerView,
  running: Schema.optionalKey(Schema.Array(ScheduleRunningRun)).annotate({
    description: "Runs of the job in progress now.",
  }),
  lastRun: Schema.optionalKey(ScheduleLastRun).annotate({
    description: "The most recently finished run, in the order runs finished.",
  }),
  skipped: Schema.optionalKey(ScheduleSkips),
});
export type ScheduleListedJob = typeof ScheduleListedJob.Type;

export const ScheduleListResult = Schema.Struct({
  jobs: Schema.Array(ScheduleListedJob),
});
export type ScheduleListResult = typeof ScheduleListResult.Type;

export const ScheduleRunResult = Schema.Struct({
  service: Schema.String,
  name: Schema.String,
  exitCode: Schema.Number,
  stdout: Schema.optionalKey(Schema.String).annotate({
    description: "The job's captured standard output; omitted when it streamed live.",
  }),
  stderr: Schema.optionalKey(Schema.String).annotate({
    description: "The job's captured standard error; omitted when it streamed live.",
  }),
});
export type ScheduleRunResult = typeof ScheduleRunResult.Type;
