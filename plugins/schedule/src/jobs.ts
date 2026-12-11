import { sha256Hex } from "@lando/sdk/digest";
import type { CommandSpec, EnvironmentValue, LandofileShape, ScheduleJob } from "@lando/sdk/schema";

export const SCHEDULE_FEATURE_ID = "schedule.compile" as const;

export type ScheduleOverlap = NonNullable<ScheduleJob["overlap"]>;

export const scheduleOverlap = (job: Pick<ScheduleJob, "overlap">): ScheduleOverlap => job.overlap ?? "skip";

export const SCHEDULE_SIDECAR_SUFFIX = "-schedule" as const;

export const scheduleSidecarName = (service: string): string => `${service}${SCHEDULE_SIDECAR_SUFFIX}`;

export interface ResolvedScheduleJob {
  readonly service: string;
  readonly name: string;
  readonly every: string;
  readonly run: CommandSpec;
  readonly user?: string;
  readonly overlap: ScheduleOverlap;
  readonly timezone: string;
  /** Service that runs the job: the name `lando logs --service` and `lando exec` take. */
  readonly sidecar: string;
}

export interface ScheduleJobIdentity {
  readonly user?: string;
}

export interface ScheduleSidecarGroup<Job extends ScheduleJobIdentity = ScheduleJobIdentity> {
  readonly name: string;
  readonly user?: string;
  readonly jobs: ReadonlyArray<Job>;
}

/**
 * The zone name a service's `TZ` selects. POSIX lets one leading `:` mean
 * "load this zone from the database"; Lando strips it, so listing, the
 * scheduler, and the planning-time zone check read the same zone.
 */
export const scheduleTimezone = (
  environment: Readonly<Record<string, EnvironmentValue>> | undefined,
): string => {
  const value = environment?.TZ;
  if (typeof value !== "string") return "UTC";
  const zone = value.startsWith(":") ? value.slice(1) : value;
  return zone.length === 0 ? "UTC" : zone;
};

const ZONE_NAME = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/u;

/**
 * Whether `zone` is an IANA zone name spelled exactly as the zone database
 * spells it. The scheduler loads zones by exact name, while the host's zone
 * lookup ignores case and also accepts POSIX rules, so both are refused here.
 */
export const isScheduleZoneName = (zone: string): boolean => {
  if (!ZONE_NAME.test(zone)) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone === zone;
  } catch (cause) {
    if (cause instanceof RangeError) return false;
    throw cause;
  }
};

export const jobsFromLandofile = (landofile: LandofileShape): ReadonlyArray<ResolvedScheduleJob> => {
  const jobs: ResolvedScheduleJob[] = [];
  for (const [service, config] of Object.entries(landofile.services ?? {})) {
    const timezone = scheduleTimezone(config.environment);
    for (const job of config.schedule ?? []) {
      jobs.push({
        service,
        name: job.name,
        every: job.every,
        run: job.run,
        ...(job.user === undefined ? {} : { user: job.user }),
        overlap: scheduleOverlap(job),
        timezone,
        sidecar: scheduleSidecarGroupName(service, job.user),
      });
    }
  }
  return jobs;
};

export const findScheduleJob = (
  jobs: ReadonlyArray<ResolvedScheduleJob>,
  name: string,
  service?: string,
): ReadonlyArray<ResolvedScheduleJob> =>
  jobs.filter((job) => job.name === name && (service === undefined || job.service === service));

const USER_SUFFIX_DIGEST_LENGTH = 6;

/**
 * Suffix that names one user. A user already spelled as lowercase letters,
 * digits, and single hyphens is its own suffix. Any other spelling is slugged
 * and tagged with a digest of the exact user, because slugging is lossy and
 * `www-data:staff` and `www-data-staff` must not share a sidecar name.
 */
const scheduleUserSuffix = (user: string): string => {
  const slug = user
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug === user ? slug : `${slug}-${sha256Hex(user).slice(0, USER_SUFFIX_DIGEST_LENGTH)}`;
};

export const scheduleSidecarGroupName = (service: string, user: string | undefined): string =>
  user === undefined
    ? scheduleSidecarName(service)
    : `${scheduleSidecarName(service)}-${scheduleUserSuffix(user)}`;

/**
 * Group a service's jobs by the exact `user:` string each job runs as. Jobs
 * without `user:` form one inherit group that keeps the parent service identity.
 * A sidecar's name derives only from the service and the group's user, so
 * reordering jobs never renames a sidecar that `schedule:run` is resolving.
 */
export const scheduleSidecarGroups = <Job extends ScheduleJobIdentity>(
  service: string,
  jobs: ReadonlyArray<Job>,
): ReadonlyArray<ScheduleSidecarGroup<Job>> => {
  const grouped = new Map<string | undefined, Job[]>();
  for (const job of jobs) {
    const entries = grouped.get(job.user);
    if (entries === undefined) grouped.set(job.user, [job]);
    else entries.push(job);
  }
  return [...grouped.entries()].map(([user, groupedJobs]) => ({
    name: scheduleSidecarGroupName(service, user),
    ...(user === undefined ? {} : { user }),
    jobs: groupedJobs,
  }));
};
