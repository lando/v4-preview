import {
  type AbsolutePath,
  AppId,
  AppliedAppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  type EngineIdentity,
  type MountPlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime } from "effect";
import { scheduleExpression } from "../src/cadence.ts";
import { SCHEDULE_FEATURE_ID } from "../src/jobs.ts";
import { scheduleServeArgv, scheduleStatePath } from "../src/scheduler-argv.ts";

export interface AppliedJob {
  readonly name: string;
  readonly every: string;
  readonly run: string | ReadonlyArray<string>;
  readonly overlap?: "skip" | "allow";
}

export interface PlannedService {
  readonly name: string;
  readonly clonedFrom?: string;
  /** The job table the sidecar's scheduler was started with. */
  readonly jobs?: ReadonlyArray<AppliedJob>;
  /** The sidecar's process argv when it is not a scheduler's, as an older Lando applied it. */
  readonly entrypoint?: ReadonlyArray<string>;
  readonly mounts?: ReadonlyArray<MountPlan>;
  readonly environment?: Readonly<Record<string, string>>;
  /** The feature that cloned it; the schedule feature unless a test says otherwise. */
  readonly feature?: string;
}

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-11-03T12:00:00Z"),
  source: "schedule.test",
  runtime: 4 as const,
};

export const APPLIED_APP_ROOT = "/srv/demo";

/** The process argv the feature gives a sidecar, recorded as the planner records a clone's command. */
const appliedEntrypoint = (sidecar: string, jobs: ReadonlyArray<AppliedJob>) =>
  scheduleServeArgv({
    state: scheduleStatePath(APPLIED_APP_ROOT, sidecar, "default"),
    zone: "UTC",
    jobs: jobs.map((job) => ({
      name: job.name,
      schedule: scheduleExpression(job.every) ?? job.every,
      run: typeof job.run === "string" ? job.run : [...job.run],
      overlap: job.overlap ?? "skip",
    })),
  });

const servicePlan = ({
  name,
  clonedFrom,
  jobs,
  entrypoint,
  mounts = [],
  environment = {},
  feature = SCHEDULE_FEATURE_ID,
}: PlannedService) =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "compose",
    provider: ProviderId.make("lando"),
    environment: { ...environment },
    mounts: [...mounts],
    metadata,
    ...(jobs === undefined ? {} : { entrypoint: [...appliedEntrypoint(name, jobs)] }),
    ...(entrypoint === undefined ? {} : { entrypoint: [...entrypoint] }),
    ...(clonedFrom === undefined
      ? {}
      : { provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature, from: clonedFrom } } }),
  });

export const scheduleAppPlan = (input: {
  readonly root: AbsolutePath;
  readonly services: ReadonlyArray<PlannedService>;
  readonly recordedRoot?: AbsolutePath;
  readonly recordedEngine?: EngineIdentity;
}): AppliedAppPlan => ({
  ...AppliedAppPlan.make({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: input.root,
    ...(input.recordedRoot === undefined
      ? {}
      : { identity: { appRoot: input.recordedRoot, ownerKey: appIdentityKey("owner", input.recordedRoot) } }),
    provider: ProviderId.make("lando"),
    services: Object.fromEntries(
      input.services.map((service) => [ServiceName.make(service.name), servicePlan(service)]),
    ),
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  }),
  ...(input.recordedEngine === undefined ? {} : { engineIdentity: input.recordedEngine }),
});

export const engineIdentity = (host: string): EngineIdentity => ({
  fingerprint: host,
  endpoint: `unix:///${host}/podman.sock`,
});

export const storageIdentity = (marker: "a" | "b"): EngineIdentity => ({
  fingerprint: `podman-storage-v1:${marker.repeat(64)}`,
  endpoint: "unix:///managed/podman.sock",
});
