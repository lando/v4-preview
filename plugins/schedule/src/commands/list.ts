import type { OutputRedactionScope } from "@lando/redaction/line-stream";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer, UserAppResolver } from "@lando/sdk/services";
import {
  type UiDocument,
  type UiField,
  type UiRow,
  type UiSection,
  type UiTableCell,
  type UiTone,
  uiCode,
  uiDocument,
  uiRows,
  uiSection,
  uiTable,
  uiText,
  worstUiTone,
} from "@lando/sdk/ui";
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

const lastRunSummary = (job: ScheduleListedJob): string | undefined => {
  const last = job.lastRun;
  if (last === undefined) return undefined;
  const code = last.outcome === "succeeded" || last.exitCode === undefined ? "" : `(${last.exitCode})`;
  return `${last.outcome}${code}@${last.finishedAt ?? last.startedAt}`;
};

const jobTone = (job: ScheduleListedJob): UiTone => {
  if (
    job.scheduler.state === "exited" ||
    job.scheduler.state === "unavailable" ||
    job.lastRun?.outcome === "failed" ||
    job.lastRun?.outcome === "signalled"
  ) {
    return "error";
  }
  if (
    job.applied === "pending-restart" ||
    job.scheduler.state === "not-started" ||
    job.scheduler.state === "not-applied" ||
    job.scheduler.state === "created" ||
    job.skipped !== undefined
  ) {
    return "warn";
  }
  return "ok";
};

/** Under a failed or signalled job, the last lines it wrote: stderr, or stdout when stderr was blank. */
const lastOutputSnippet = (
  job: ScheduleListedJob,
): { readonly stream: "stderr" | "stdout"; readonly lines: ReadonlyArray<string> } | undefined => {
  const last = job.lastRun;
  if (last?.output === undefined || (last.outcome !== "failed" && last.outcome !== "signalled")) {
    return undefined;
  }
  const stderr = tailDisplayLines(last.output.stderr);
  if (stderr.length > 0) return { stream: "stderr", lines: stderr };
  const stdout = tailDisplayLines(last.output.stdout);
  return stdout.length > 0 ? { stream: "stdout", lines: stdout } : undefined;
};

const lastRunText = (job: ScheduleListedJob): string => {
  const summary = lastRunSummary(job);
  return summary === undefined ? "" : `  last=${summary}`;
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

const lastOutputLines = (job: ScheduleListedJob): ReadonlyArray<string> => {
  const snippet = lastOutputSnippet(job);
  return snippet === undefined
    ? []
    : [`    last ${snippet.stream} lines:`, ...snippet.lines.map((line) => `    | ${line}`)];
};

const renderPlainScheduleList = (result: ScheduleListResult): string =>
  result.jobs.length === 0
    ? "No scheduled jobs."
    : result.jobs.map((job) => [jobLine(job), ...lastOutputLines(job)].join("\n")).join("\n");

export const buildScheduleListDocument = (result: ScheduleListResult): UiDocument => {
  if (result.jobs.length === 0) {
    return uiDocument({
      title: "Scheduled jobs",
      tone: "info",
      blocks: [uiText("No scheduled jobs.", { dim: true })],
      footer: "0 jobs",
    });
  }
  const tones = result.jobs.map((job) => jobTone(job));
  const tableRows: ReadonlyArray<ReadonlyArray<UiTableCell>> = result.jobs.map((job, index) => {
    const exit = job.scheduler.exitCode === undefined ? "" : `(${job.scheduler.exitCode})`;
    const pending = job.applied === "pending-restart" ? " · pending restart" : "";
    const status = `${job.scheduler.state}${exit}${pending}`;
    return [
      `${job.service}.${job.name}`,
      job.every,
      job.sidecar,
      { text: status, tone: tones[index] ?? "info", glyph: true },
      job.nextRun ?? "unknown",
      lastRunSummary(job) ?? { text: "—", muted: true },
    ];
  });
  const detailRows: UiRow[] = result.jobs.flatMap((job, index) => {
    const fields: UiField[] = [
      ...(job.timezone === "UTC" ? [] : [{ label: "tz", value: job.timezone }]),
      ...(job.user === undefined ? [] : [{ label: "user", value: job.user }]),
      ...(job.overlap === "allow" ? [{ label: "overlap", value: "allow" }] : []),
      ...(job.running === undefined ? [] : [{ label: "running", value: String(job.running.length) }]),
      ...(job.skipped === undefined ? [] : [{ label: "skipped", value: String(job.skipped.count) }]),
    ];
    if (
      fields.length === 0 &&
      job.scheduler.detail === undefined &&
      job.scheduler.remediation === undefined
    ) {
      return [];
    }
    return [
      {
        label: `${job.service}.${job.name}`,
        tone: tones[index] ?? "info",
        ...(fields.length === 0 ? {} : { fields }),
        ...(job.scheduler.detail === undefined ? {} : { detail: job.scheduler.detail }),
        ...(job.scheduler.remediation === undefined ? {} : { remedy: job.scheduler.remediation }),
      },
    ];
  });
  const sections: UiSection[] = [
    ...(detailRows.length === 0 ? [] : [uiSection("Details", [uiRows(detailRows)])]),
    ...result.jobs.flatMap((job) => {
      const snippet = lastOutputSnippet(job);
      if (snippet === undefined) return [];
      return [
        uiSection(`Last ${snippet.stream} · ${job.service}.${job.name}`, [uiCode(snippet.lines.join("\n"))], {
          tone: "error",
        }),
      ];
    }),
  ];
  return uiDocument({
    title: "Scheduled jobs",
    tone: worstUiTone(tones),
    blocks: [uiTable(["JOB", "EVERY", "SIDECAR", "STATUS", "NEXT RUN", "LAST RUN"], tableRows)],
    ...(sections.length === 0 ? {} : { sections }),
    footer: `${result.jobs.length} ${result.jobs.length === 1 ? "job" : "jobs"}`,
  });
};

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
    yield* renderer.output.document(buildScheduleListDocument(result), {
      plain: renderPlainScheduleList(result),
    });
  }),
} as const satisfies ExecutableCommandSpec<ScheduleListResult>;
