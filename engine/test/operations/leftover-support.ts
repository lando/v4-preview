import { LandofileParseError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { LandofileService, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, matchesListFilter } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { plan as base, makeHarness, web } from "./start-progress-topology-support.ts";

const DATA_ROOT = "/lando-data/mine";

export const serviceNamed = (name: string, overrides: Partial<ServicePlan> = {}): ServicePlan =>
  makeServicePlanFixture({ ...web, name: ServiceName.make(name), endpoints: [], ...overrides });

/** What the last completed start recorded: `web` alone. */
export const applied: AppPlan = makeAppPlanFixture({
  ...base,
  identity: { ...base.identity, dataRoot: DATA_ROOT } as NonNullable<AppPlan["identity"]>,
});

/** The Landofile now also has `worker`; the start that added it failed. */
export const desired: AppPlan = makeAppPlanFixture({
  ...applied,
  services: { ...applied.services, [ServiceName.make("worker")]: serviceNamed("worker") },
  primaryService: applied.primaryService,
});

/** A container of `applied`'s app as a provider lists it, labels included. */
export const container = (
  service: string,
  overrides: Partial<ServiceRuntimeInfo> & { readonly dataRoot?: string; readonly scratch?: true } = {},
): ServiceRuntimeInfo => {
  const { dataRoot = DATA_ROOT, scratch, ...fields } = overrides;
  const appRoot = fields.appRoot ?? AbsolutePath.make(applied.identity?.appRoot ?? applied.root);
  return {
    app: applied.id,
    service: ServiceName.make(service),
    providerId: applied.provider,
    containerId: `cid-${service}`,
    status: "exited",
    publications: { status: "unknown" },
    labels: {
      "dev.lando.app": String(fields.app ?? applied.id),
      "dev.lando.app-root": appRoot,
      "dev.lando.service": service,
      [LANDO_DATA_ROOT_LABEL]: dataRoot,
      ...(scratch ? { "dev.lando.scratch": "TRUE", "dev.lando.scratch-id": String(applied.id) } : {}),
    },
    ...fields,
    appRoot,
  } as ServiceRuntimeInfo;
};

/** Containers that carry the app's own ids and service names but belong to something else. */
export const strangers = [
  container("elsewhere", { appRoot: AbsolutePath.make(`${applied.root}-other`), status: "running" }),
  container("other-lando", { dataRoot: "/lando-data/theirs", status: "running" }),
];

/** The app's Landofile no longer loads. */
export const brokenLandofile = () => {
  const broken = Effect.fail(
    new LandofileParseError({
      message: "broken",
      filePath: `${applied.root}/.lando.yml`,
      line: 1,
      column: 1,
      layer: "canonical",
      remediation: "Fix it.",
    }),
  );
  return Layer.succeed(LandofileService, {
    discover: broken,
    discoverAt: () => broken,
  } as unknown as LandofileService["Service"]);
};

type HarnessOptions = Omit<
  NonNullable<Parameters<typeof makeHarness>[0]>,
  "appliedState" | "appliedPlans" | "divergent" | "resolveAppliedPlan" | "resolveTeardownEvidence"
> & {
  /** What the last completed start recorded; `null` when no start ever completed. */
  readonly record?: AppPlan | null;
};

/** The recorded app, plus whatever containers `observed` holds. `listed` counts inventory reads. */
export const leftoverHarness = (
  observed: ReadonlyArray<ServiceRuntimeInfo>,
  { record = applied, ...options }: HarnessOptions = {},
) => {
  const listed: unknown[] = [];
  const applies: string[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    resolveAppliedPlan: () => Effect.succeed(record === null ? undefined : appliedPlanRecord(record)),
    appliedPlans: record === null ? [] : [appliedPlanRecord(record)],
    onApply: () => {
      applies.push("apply");
    },
    ...options,
    providerOverrides: {
      list: (filter) =>
        Effect.sync(() => {
          listed.push(filter);
          return filter.includeUnplanned === true
            ? observed.filter((row) => matchesListFilter(filter, row))
            : [];
        }),
      ...options.providerOverrides,
    },
  });
  return { ...harness, listed, applies };
};
