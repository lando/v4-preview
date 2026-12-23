import { ServiceFeatureError } from "@lando/sdk/errors";
import type { ScheduleJob } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { Effect } from "effect";

import { scheduleExpression } from "./cadence.ts";
import {
  SCHEDULE_FEATURE_ID,
  isScheduleZoneName,
  scheduleOverlap,
  scheduleSidecarGroups,
  scheduleTimezone,
} from "./jobs.ts";
import {
  SCHEDULE_ARGV_MAX_BYTES,
  SCHEDULE_JOB_JSON_MAX_BYTES,
  type SchedulerJob,
  argvBytes,
  scheduleServeArgv,
  scheduleStatePath,
  schedulerJobJson,
} from "./scheduler-argv.ts";

const planningError = (input: {
  readonly service: string;
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
  readonly remediation: string;
}) =>
  new ServiceFeatureError({
    feature: SCHEDULE_FEATURE_ID,
    service: input.service,
    message: input.message,
    issues: [{ path: [...input.path], message: input.message }],
    remediation: input.remediation,
  });

/**
 * One job in the scheduler's terms, or the planning error that keeps it out:
 * a schedule with no six-field text (the schema already refuses those) or a
 * job too large for one `--job` argument.
 */
const schedulerJob = (service: string, jobs: ReadonlyArray<ScheduleJob>, job: ScheduleJob) => {
  const index = jobs.indexOf(job);
  const schedule = scheduleExpression(job.every);
  if (schedule === undefined)
    return Effect.fail(
      planningError({
        service,
        path: ["schedule", index, "every"],
        message: `Scheduled job ${service}.${job.name} has a schedule Lando cannot run: ${job.every}.`,
        remediation: "Use a 5-field cron expression, a named schedule such as @hourly, or @every.",
      }),
    );
  const entry: SchedulerJob = { name: job.name, schedule, run: job.run, overlap: scheduleOverlap(job) };
  const bytes = new TextEncoder().encode(schedulerJobJson(entry)).byteLength;
  return bytes <= SCHEDULE_JOB_JSON_MAX_BYTES
    ? Effect.succeed(entry)
    : Effect.fail(
        planningError({
          service,
          path: ["schedule", index, "run"],
          message: `Scheduled job ${service}.${job.name} is ${bytes} bytes once encoded for the scheduler; the limit is ${SCHEDULE_JOB_JSON_MAX_BYTES}.`,
          remediation: "Move the job's commands into a script in the app and run that script.",
        }),
      );
};

// A sidecar with no authored user runs as the realized project user. Releases that
// ran it as the image user keyed that state "default", so this must not reuse that key.
const IMPLICIT_STATE_OWNER = "project-user";

export const scheduleCompileFeature: AppFeatureDefinition = {
  id: SCHEDULE_FEATURE_ID,
  priority: 200,
  activatedBy: { services: {} },
  // Reads every selected service and clones sidecars from them; writes no draft.
  mutates: {},
  apply: Effect.fn("ScheduleCompileFeature.apply")(function* (ctx) {
    for (const service of ctx.selected) {
      const jobs = service.normalizedConfig.schedule ?? [];
      if (jobs.length === 0) continue;
      // Listing and the scheduler must agree on one zone, so the sidecar always
      // names its zone instead of trusting the image's database.
      const zone = scheduleTimezone(service.normalizedConfig.environment);
      if (!isScheduleZoneName(zone))
        return yield* planningError({
          service: service.serviceName,
          path: ["environment", "TZ"],
          message: `Scheduled jobs for service ${service.serviceName} use TZ=${zone}, which is not a time zone name Lando knows, spelled as the zone database spells it.`,
          remediation:
            "Set TZ to an IANA zone name such as America/Chicago or UTC, with its exact capitalization.",
        });
      for (const group of scheduleSidecarGroups(service.serviceName, jobs)) {
        const entries = yield* Effect.forEach(group.jobs, (job) =>
          schedulerJob(service.serviceName, jobs, job),
        );
        const command = scheduleServeArgv({
          state: scheduleStatePath(
            ctx.appRoot,
            group.name,
            group.user ?? service.normalizedConfig.user ?? IMPLICIT_STATE_OWNER,
          ),
          zone,
          jobs: entries,
        });
        const bytes = argvBytes(command);
        if (bytes > SCHEDULE_ARGV_MAX_BYTES)
          return yield* planningError({
            service: service.serviceName,
            path: ["schedule"],
            message: `The scheduled jobs that ${group.name} runs need ${bytes} bytes of process arguments; the limit is ${SCHEDULE_ARGV_MAX_BYTES}.`,
            remediation: "Move long job commands into scripts in the app and run those scripts.",
          });
        ctx.addClonedService({
          from: service.serviceName,
          name: group.name,
          ...(group.user === undefined ? {} : { user: group.user }),
          command: [...command],
          ...(group.jobs.some((job) => typeof job.run === "string") ? { requiresShell: true } : {}),
          omitConfigKeys: ["schedule"],
        });
      }
    }
  }),
};
