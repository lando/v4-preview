import {
  type AppPlan,
  PortablePath,
  type ServicePlan,
  type VolumeInfo,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

const dataTarget = PortablePath.make("/var/lib/mysql");
const store = "version-test-data";
const digest = `sha256:${"1".repeat(64)}`;

/** A service whose contract mount is a data store, versioned to `image`. */
export const versionedService = (
  base: ServicePlan,
  input: { readonly image: string; readonly store?: string; readonly upgrade?: "in-place" | "unsupported" },
): ServicePlan =>
  makeServicePlanFixture({
    ...base,
    serviceTypeId: `mariadb:${input.image}`,
    artifact: { kind: "ref", ref: `mariadb:${input.image}`, digest },
    mounts: [
      ...base.mounts,
      { type: "volume", target: dataTarget, store: input.store ?? store, readOnly: false },
    ],
    dataVersion: {
      target: dataTarget,
      label: "MariaDB",
      series: {
        image: input.image,
        depth: 2,
        records: [
          {
            path: PortablePath.make(`${dataTarget}/mariadb_upgrade_info`),
            pattern: String.raw`^(\d+\.\d+\.\d+)`,
          },
        ],
        upgrade: input.upgrade ?? "in-place",
      },
      refusals: [],
    },
  });

export const versionedPlan = (
  plan: AppPlan,
  base: ServicePlan,
  image: string,
  upgrade: "in-place" | "unsupported" = "in-place",
): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: { ...plan.services, [base.name]: versionedService(base, { image, upgrade }) },
    stores: [...plan.stores, { kind: "data", scope: "service", name: store }],
    primaryService: plan.primaryService,
  });

export const databaseRuntime = (plan: AppPlan, service: ServicePlan["name"]) =>
  ({
    app: plan.id,
    appRoot: planAppIdentity(plan).appRoot,
    service,
    providerId: plan.provider,
    status: "running",
    containerId: "database-original",
    imageIdentity: digest,
    publications: { status: "unknown" },
  }) satisfies ServiceRuntimeInfo;

export const databaseVolume = (plan: AppPlan, nativeName = store): VolumeInfo => ({
  ref: { app: planDataId(plan), store: nativeName },
  identity: {
    nativeName,
    ownerRoot: planAppIdentity(plan).appRoot,
    coordinationKey: "database-volume-lock",
    generation: "database-volume-generation",
    origin: "created",
  },
});
