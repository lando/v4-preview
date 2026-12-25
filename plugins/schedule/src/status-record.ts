import { Option, Result, Schema } from "effect";

// The run record the scheduler keeps at `<state>/status.json` in each sidecar.

const RunTrigger = Schema.Literals(["timer", "manual"]).annotate({
  description: "`timer` for a run the schedule started, `manual` for `lando schedule:run`.",
});

export const ScheduleRunningRun = Schema.Struct({
  runId: Schema.String.annotate({ description: "Identifier of this run, unique within the sidecar." }),
  trigger: RunTrigger,
  startedAt: Schema.String.annotate({ description: "UTC RFC 3339 time the run started, for display." }),
});
export type ScheduleRunningRun = typeof ScheduleRunningRun.Type;

const ScheduleRunOutput = Schema.Struct({
  stdout: Schema.String.annotate({ description: "The end of the run's standard output." }),
  stderr: Schema.String.annotate({ description: "The end of the run's standard error." }),
  stdoutTruncated: Schema.Boolean.annotate({
    description: "Whether the run wrote more standard output than `stdout` holds.",
  }),
  stderrTruncated: Schema.Boolean.annotate({
    description: "Whether the run wrote more standard error than `stderr` holds.",
  }),
});

export const ScheduleLastRun = Schema.Struct({
  runId: Schema.String.annotate({ description: "Identifier of the run, unique within the sidecar." }),
  trigger: RunTrigger,
  startedAt: Schema.String.annotate({ description: "UTC RFC 3339 time the run started, for display." }),
  finishedAt: Schema.optionalKey(Schema.String).annotate({
    description:
      "UTC RFC 3339 time the run ended; absent for an interrupted run, whose end was not observed.",
  }),
  outcome: Schema.Literals(["succeeded", "failed", "signalled", "interrupted"]).annotate({
    description:
      "`succeeded` exited 0, `failed` exited nonzero or could not start, `signalled` ended on a signal, `interrupted` lost its process (the sidecar stopped or the manual run's client went away) before the job ended.",
  }),
  exitCode: Schema.optionalKey(Schema.Number).annotate({
    description: "The run's exit code; 128 plus the signal number for a signalled run.",
  }),
  signal: Schema.optionalKey(Schema.Number).annotate({ description: "Signal number that ended the run." }),
  output: Schema.optionalKey(ScheduleRunOutput).annotate({
    description:
      "The last 4096 bytes of each output stream, with secrets redacted. A stream that was cut loses its partial first line. Absent for an interrupted run.",
  }),
});
export type ScheduleLastRun = typeof ScheduleLastRun.Type;

export const ScheduleSkips = Schema.Struct({
  count: Schema.Number.annotate({
    description: "Timed runs skipped because a run of the job was still going.",
  }),
  lastAt: Schema.String.annotate({ description: "UTC RFC 3339 time of the most recent skip, for display." }),
});
export type ScheduleSkips = typeof ScheduleSkips.Type;

const ScheduleRecordJob = Schema.Struct({
  nextRun: Schema.optionalKey(Schema.String),
  running: Schema.optionalKey(Schema.Array(ScheduleRunningRun)),
  lastResult: Schema.optionalKey(ScheduleLastRun),
  skipped: Schema.optionalKey(ScheduleSkips),
});

const ScheduleStatusRecord = Schema.Struct({
  version: Schema.Literal(1),
  jobs: Schema.Record(Schema.String, ScheduleRecordJob),
});
export type ScheduleStatusRecord = typeof ScheduleStatusRecord.Type;

/** The record file's text; undefined when it is not a record this Lando reads. */
export const decodeScheduleStatusRecord = (text: string): ScheduleStatusRecord | undefined => {
  const parsed = Result.try((): unknown => JSON.parse(text));
  if (Result.isFailure(parsed)) return undefined;
  return Option.getOrUndefined(Schema.decodeUnknownOption(ScheduleStatusRecord)(parsed.success));
};

/**
 * A record read from a sidecar that is not running: every run it still lists
 * lost its process with the container. The scheduler settles them the same
 * way, in list order, when it next starts, so the last one becomes the last
 * result. A stopped scheduler has no next run.
 */
export const settleStoppedRecord = (record: ScheduleStatusRecord): ScheduleStatusRecord => ({
  version: record.version,
  jobs: Object.fromEntries(
    Object.entries(record.jobs).map(([name, job]) => {
      const lost = job.running?.at(-1);
      const lastResult = lost === undefined ? job.lastResult : { ...lost, outcome: "interrupted" as const };
      return [
        name,
        {
          ...(lastResult === undefined ? {} : { lastResult }),
          ...(job.skipped === undefined ? {} : { skipped: job.skipped }),
        },
      ];
    }),
  ),
});
