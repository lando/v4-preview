import type { OutputRedactionScope } from "@lando/redaction/line-stream";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer, UserAppResolver } from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";

import { appliedJobIsCurrent, appliedSchedule } from "../applied.ts";
import { type ResolvedScheduleJob, jobsFromLandofile } from "../jobs.ts";
import { formatNextRun, nextRunAt } from "../next-run.ts";
import { type ScheduleObservation, observeSchedules } from "../observe.ts";
import { makeTailRedaction, redactTail, tailDisplayLines } from "../output-tail.ts";
import {
  type ScheduleListResult,
  ScheduleListResult as ScheduleListResultSchema,
  type ScheduleListedJob,
} from "../schemas.ts";
import type { ScheduleLastRun } from "../status-record.ts";

type ObservedFields = Pick<
  ScheduleListedJob,
  "nextRun" | "applied" | "scheduler" | "running" | "lastRun" | "skipped"
>;

/** The run's output tails as they may be shown: each one redacted whole, before any cut. */
const redactedRun = (scope: OutputRedactionScope, run: ScheduleLastRun): ScheduleLastRun =>
  run.output === undefined
    ? run
    : {
        ...run,
        output: {
          ...run.output,
          stdout: redactTail(scope, run.output.stdout, run.output.stdoutTruncated),
          stderr: redactTail(scope, run.output.stderr, run.output.stderrTruncated),
        },
      };

const observedFields = (
  job: ResolvedScheduleJob,
  observation: ScheduleObservation,
  projected: string | undefined,
  scope: OutputRedactionScope | undefined,
): ObservedFields => {
  const projection = projected === undefined ? {} : { nextRun: projected };
  switch (observation.kind) {
    case "not-started":
      return {
        ...projection,
        scheduler: {
          state: "not-started",
          remediation: "Run `lando start` to start the app and its schedule.",
        },
      };
    case "unavailable":
      return { ...projection, scheduler: observation.scheduler };
    case "applied": {
      const applied = appliedSchedule(observation.plan, job);
      const sidecar = observation.sidecars.get(job.sidecar);
      if (applied.kind === "missing" || sidecar === undefined)
        return {
          ...projection,
          applied: "pending-restart",
          scheduler: { state: "not-applied", remediation: "Run `lando restart` to apply the schedule." },
        };
      const state = sidecar.record?.jobs[job.name];
      const current = appliedJobIsCurrent(applied, job);
      // The running scheduler's own due time wins: it is what will fire, timed with
      // the zone data the scheduler carries rather than the host's. It is spelled
      // like the projection, whatever precision the record keeps.
      const scheduled =
        state?.nextRun === undefined
          ? undefined
          : formatNextRun(Option.getOrUndefined(DateTime.make(state.nextRun)));
      const nextRun =
        current && sidecar.scheduler.state === "running" && scheduled !== undefined ? scheduled : projected;
      const running = state?.running ?? [];
      return {
        ...(nextRun === undefined ? {} : { nextRun }),
        applied: current ? "current" : "pending-restart",
        scheduler: sidecar.scheduler,
        ...(running.length === 0 ? {} : { running }),
        ...(state?.lastResult === undefined || scope === undefined
          ? {}
          : { lastRun: redactedRun(scope, state.lastResult) }),
        ...(state?.skipped === undefined ? {} : { skipped: state.skipped }),
      };
    }
  }
};

const lastRunText = (job: ScheduleListedJob): string => {
  const last = job.lastRun;
  if (last === undefined) return "";
  const code = last.outcome === "succeeded" || last.exitCode === undefined ? "" : `(${last.exitCode})`;
  return `  last=${last.outcome}${code}@${last.finishedAt ?? last.startedAt}`;
};

const jobLine = (job: ScheduleListedJob): string => {
  const next = job.nextRun === undefined ? "unknown" : job.nextRun;
  const user = job.user === undefined ? "" : `  user=${job.user}`;
  const overlap = job.overlap === "allow" ? "  overlap=allow" : "";
  const exit = job.scheduler.exitCode === undefined ? "" : `(${job.scheduler.exitCode})`;
  const running = job.running === undefined ? "" : `  running=${job.running.length}`;
  const skipped = job.skipped === undefined ? "" : `  skipped=${job.skipped.count}`;
  const pending = job.applied === "pending-restart" ? "  pending-restart" : "";
  return `${job.service}.${job.name}  ${job.every}  next=${next}  tz=${job.timezone}${user}${overlap}  sidecar=${job.sidecar}  scheduler=${job.scheduler.state}${exit}${running}${lastRunText(job)}${skipped}${pending}`;
};

/** Under a failed or signalled job, the last lines it wrote: stderr, or stdout when stderr was blank. */
const lastOutputLines = (job: ScheduleListedJob): ReadonlyArray<string> => {
  const last = job.lastRun;
  if (last?.output === undefined || (last.outcome !== "failed" && last.outcome !== "signalled")) return [];
  const stderr = tailDisplayLines(last.output.stderr);
  const [stream, lines] =
    stderr.length > 0 ? ["stderr", stderr] : ["stdout", tailDisplayLines(last.output.stdout)];
  return lines.length === 0 ? [] : [`    last ${stream} lines:`, ...lines.map((line) => `    | ${line}`)];
};

const jobBlock = (job: ScheduleListedJob): string => [jobLine(job), ...lastOutputLines(job)].join("\n");

export const spec = {
  id: "schedule:list",
  namespace: "schedule",
  bootstrap: "app",
  flags: {
    service: { type: "string", description: "Limit the list to one service." },
  },
  resultSchema: ScheduleListResultSchema,
  run: Effect.fn("Schedule.list")(function* (input) {
    const userApps = yield* UserAppResolver;
    const landofile = yield* userApps.current;
    const service = typeof input.flags.service === "string" ? input.flags.service : undefined;
    const now = yield* DateTime.now;
    const resolved = jobsFromLandofile(landofile.document).filter(
      (job) => service === undefined || job.service === service,
    );
    // No jobs, no observation: the list never contacts a provider for nothing.
    if (resolved.length === 0) return { jobs: [] };
    const observation = yield* observeSchedules({
      appRoot: landofile.context.appRoot,
      appName: landofile.document.name,
      jobs: resolved,
    });
    const scope = observation.kind === "applied" ? yield* makeTailRedaction(observation.plan) : undefined;
    const jobs = resolved.map((job): ScheduleListedJob => {
      const projected = formatNextRun(nextRunAt(job.every, now, job.timezone));
      return {
        service: job.service,
        name: job.name,
        every: job.every,
        run: job.run,
        overlap: job.overlap,
        ...(job.user === undefined ? {} : { user: job.user }),
        timezone: job.timezone,
        sidecar: job.sidecar,
        ...observedFields(job, observation, projected, scope),
      };
    });
    return { jobs };
  }),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    if (result.jobs.length === 0) {
      yield* renderer.output.stdout("No scheduled jobs.\n");
      return;
    }
    yield* renderer.output.stdout(`${result.jobs.map(jobBlock).join("\n")}\n`);
  }),
} as const satisfies ExecutableCommandSpec<ScheduleListResult>;
