import { canonicalJson } from "@lando/sdk/digest";
import {
  type AppPlanBase,
  CLONED_SERVICE_PROVENANCE_KEY,
  ServiceName,
  type ServicePlan,
  clonedServiceParent,
} from "@lando/sdk/schema";
import { Predicate } from "effect";

import { scheduleExpression } from "./cadence.ts";
import { type ResolvedScheduleJob, SCHEDULE_FEATURE_ID } from "./jobs.ts";
import { type SchedulerJob, parseScheduleServeArgv } from "./scheduler-argv.ts";

/**
 * The schedule the applied plan gave a job's sidecar, read from the sidecar's
 * process argv. `missing` means the plan has no service of the sidecar's name
 * that this feature cloned from the job's service, which a same-named authored
 * service or another feature's clone is not. A sidecar whose argv this reader
 * cannot parse (an older Lando applied it) carries no table, so every job on it
 * needs a restart.
 */
export type AppliedSchedule =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" }
  | {
      readonly kind: "applied";
      readonly jobs: ReadonlyMap<string, SchedulerJob>;
      readonly timezone: string;
      /** The scheduler's state directory inside the sidecar. */
      readonly state: string;
    };

const clonedByScheduleFeature = (service: ServicePlan): boolean => {
  const stamp = service.provenance?.[CLONED_SERVICE_PROVENANCE_KEY];
  return Predicate.isObject(stamp) && stamp.feature === SCHEDULE_FEATURE_ID;
};

export const appliedSchedule = (
  plan: AppPlanBase,
  job: Pick<ResolvedScheduleJob, "service" | "sidecar">,
): AppliedSchedule => {
  const service = plan.services[ServiceName.make(job.sidecar)];
  if (
    service === undefined ||
    clonedServiceParent(service) !== job.service ||
    !clonedByScheduleFeature(service)
  )
    return { kind: "missing" };
  const table = parseScheduleServeArgv(service.entrypoint);
  return table === undefined
    ? { kind: "unreadable" }
    : {
        kind: "applied",
        jobs: new Map(table.jobs.map((entry) => [entry.name, entry])),
        timezone: table.zone,
        state: table.state,
      };
};

/** Whether the running sidecar runs this job exactly as the Landofile now declares it. */
export const appliedJobIsCurrent = (applied: AppliedSchedule, job: ResolvedScheduleJob): boolean => {
  switch (applied.kind) {
    case "missing":
    case "unreadable":
      return false;
    case "applied": {
      const entry = applied.jobs.get(job.name);
      const declared: SchedulerJob = {
        name: job.name,
        schedule: scheduleExpression(job.every) ?? job.every,
        run: job.run,
        overlap: job.overlap,
      };
      return (
        entry !== undefined &&
        applied.timezone === job.timezone &&
        canonicalJson(entry) === canonicalJson(declared)
      );
    }
  }
};
