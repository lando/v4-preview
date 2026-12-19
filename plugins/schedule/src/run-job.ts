import { enginePlacementMismatch } from "@lando/sdk/engine-placement";
import { PlanReplanRequiredError, ServiceExecError } from "@lando/sdk/errors";
import { commandWarningEvent } from "@lando/sdk/events";
import { ServiceName } from "@lando/sdk/schema";
import {
  EventService,
  RuntimeProviderRegistry,
  StreamFrameSink,
  UserAppResolver,
  collectExecStream,
  execContainerEndedWarning,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";

import { type AppliedSchedule, appliedSchedule } from "./applied.ts";
import { ScheduleJobAmbiguousError, ScheduleJobNotFoundError } from "./errors.ts";
import { type ResolvedScheduleJob, findScheduleJob, jobsFromLandofile } from "./jobs.ts";
import { scheduleRunArgv } from "./scheduler-argv.ts";

/**
 * The applied sidecar's state directory when it can run this job manually as
 * the Landofile now declares it, or why it cannot. A changed `run` is not a
 * reason: a manual run executes the Landofile's current command. A missing
 * job, a different user group (which names another sidecar), or a different
 * overlap policy is, because the scheduler would admit the run under a policy
 * the Landofile no longer declares.
 */
const appliedRunState = (
  applied: AppliedSchedule,
  job: ResolvedScheduleJob,
): { readonly state: string } | { readonly refusal: string } => {
  const label = `${job.service}.${job.name}`;
  switch (applied.kind) {
    case "missing":
      return {
        refusal: `Scheduled job ${label} runs in ${job.sidecar}, but the applied plan has no such service cloned from ${job.service}.`,
      };
    case "unreadable":
      return {
        refusal: `Scheduled job ${label} runs in ${job.sidecar}, which an earlier Lando started with a schedule this one cannot read.`,
      };
    case "applied": {
      const entry = applied.jobs.get(job.name);
      if (entry === undefined)
        return { refusal: `Scheduled job ${label} is not in the schedule ${job.sidecar} is running.` };
      if (entry.overlap !== job.overlap)
        return {
          refusal: `Scheduled job ${label} has overlap: ${job.overlap} in the Landofile, but ${job.sidecar} is running it with overlap: ${entry.overlap}.`,
        };
      return { state: applied.state };
    }
  }
};

const resolveScheduleJob = Effect.fn("Schedule.resolveJob")(function* (
  name: string,
  service: string | undefined,
) {
  const userApps = yield* UserAppResolver;
  const landofile = yield* userApps.current;
  const jobs = jobsFromLandofile(landofile.document);
  const matches = findScheduleJob(jobs, name, service);
  const job = matches[0];
  if (job === undefined) {
    const available = jobs.map((entry) => `${entry.service}.${entry.name}`);
    return yield* Effect.fail(
      new ScheduleJobNotFoundError({
        message:
          service === undefined
            ? `No scheduled job named ${name}.`
            : `No scheduled job named ${name} on service ${service}.`,
        name,
        ...(service === undefined ? {} : { service }),
        available,
        remediation:
          jobs.length === 0
            ? "Add a schedule: list on a service in the Landofile."
            : `Choose one of: ${available.join(", ")}.`,
      }),
    );
  }
  if (matches.length > 1) {
    const services = matches.map((entry) => entry.service);
    return yield* Effect.fail(
      new ScheduleJobAmbiguousError({
        message: `Job name ${name} is used on more than one service.`,
        name,
        services,
        remediation: `Pass --service with one of: ${services.join(", ")}.`,
      }),
    );
  }
  return { document: landofile.document, appRoot: landofile.context.appRoot, job };
});

export const runScheduleJob = Effect.fn("Schedule.runJob")(function* (input: {
  readonly name: string;
  readonly service?: string;
}) {
  const { document, appRoot, job } = yield* resolveScheduleJob(input.name, input.service);
  const registry = yield* RuntimeProviderRegistry;
  const discovered = yield* registry.resolveAppliedPlan(appRoot, undefined, "exact");
  const planned = discovered === undefined ? undefined : yield* registry.readAppliedPlanStrict(discovered);
  if (
    planned === undefined ||
    discovered === undefined ||
    (planned.identity?.appRoot ?? planned.root) !== (discovered.identity?.appRoot ?? discovered.root)
  ) {
    return yield* Effect.fail(
      new PlanReplanRequiredError({
        app: document.name ?? appRoot,
        providerId: "unobserved",
        operation: "schedule run",
        message: "No applied plan is available for this app.",
        remediation: "Run `lando start` so the parent service is running, then retry.",
      }),
    );
  }
  const provider = yield* registry.select(planned);
  const mismatch = enginePlacementMismatch({ provider, kind: "user", records: [planned] });
  if (mismatch !== undefined) return yield* Effect.fail(mismatch);
  // The timer runs this job inside the sidecar for its user group, so run there
  // too: the sidecar already carries the job's user, home, cwd, and environment.
  const sidecarName = ServiceName.make(job.sidecar);
  const admission = appliedRunState(appliedSchedule(planned, job), job);
  if ("refusal" in admission) {
    return yield* Effect.fail(
      new PlanReplanRequiredError({
        app: document.name ?? appRoot,
        providerId: planned.provider,
        operation: "schedule run",
        message: admission.refusal,
        remediation: "Run `lando restart` to apply the schedule, then retry.",
      }),
    );
  }
  // With a live sink the job's output streams as it runs and stays out of the result;
  // without one (YAML, a caller that does not stream) it is collected into the result.
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  const result = yield* collectExecStream(
    provider.execStream(
      { app: planned.id, service: sidecarName, plan: planned },
      {
        // The client asks the sidecar's scheduler to admit the run, so a manual run of a
        // `skip` job waits for a run in progress, then runs the job itself under this
        // supervised exec and reports its result for `schedule:list`.
        command: scheduleRunArgv({ state: admission.state, job: job.name, run: job.run }),
      },
    ),
    sink,
    {
      failure: () =>
        new ServiceExecError({
          providerId: provider.id,
          operation: "exec",
          service: sidecarName,
          message: `Scheduled job ${job.service}.${job.name} ended without an observed exit status.`,
          remediation:
            "The job may have finished or may still be running. Check what it changed before rerunning it.",
        }),
    },
  );
  if (result.containerEnded !== undefined) {
    const events = Option.getOrUndefined(yield* Effect.serviceOption(EventService));
    if (events !== undefined) {
      const warning = execContainerEndedWarning(String(sidecarName), result.containerEnded);
      const timestamp = yield* DateTime.now;
      yield* events.publish(commandWarningEvent(warning, timestamp)).pipe(Effect.ignore);
    }
  }
  return {
    service: job.service,
    name: job.name,
    exitCode: result.exitCode,
    ...(result.stdout === undefined ? {} : { stdout: result.stdout }),
    ...(result.stderr === undefined ? {} : { stderr: result.stderr }),
  };
});
