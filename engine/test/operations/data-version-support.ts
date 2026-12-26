import {
  type AppPlan,
  PortablePath,
  type ServiceDataVersion,
  type ServicePlan,
  type VolumeInfo,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { ArtifactPullSpec, PulledArtifact, ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime } from "effect";

const dataTarget = PortablePath.make("/var/lib/mysql");
const store = "version-test-data";
const digest = `sha256:${"1".repeat(64)}`;

/** The image id a tag's image has in these tests: one per version, never the digest. */
export const imageIdOf = (version: string) =>
  `sha256:${version.replaceAll(/[^\da-f]/gu, "").padEnd(64, "0")}`;

export const VERSION_ENV = {
  mariadb: "MARIADB_VERSION",
  mysql: "MYSQL_VERSION",
  postgres: "PG_MAJOR",
} as const;

/** What a provider reports for a pulled database image: its version is in its environment. */
export const pulledDatabaseImage = (
  { ref, readEnv }: ArtifactPullSpec,
  providerId: PulledArtifact["providerId"],
): PulledArtifact => {
  const [, family, version] = /^(mariadb|mysql|postgres):(\d+(?:\.\d+)?)$/u.exec(ref) ?? [];
  return {
    ref,
    providerId,
    digest: ref.includes("@") ? ref.slice(ref.indexOf("@") + 1) : digest,
    ...(version === undefined ? {} : { imageId: imageIdOf(version) }),
    ...(version === undefined || readEnv === undefined
      ? {}
      : {
          env: Object.fromEntries(
            readEnv.flatMap((name) =>
              name === VERSION_ENV[family as keyof typeof VERSION_ENV]
                ? [[name, family === "mariadb" ? `1:${version}.13+maria~ubu2404` : version]]
                : [],
            ),
          ),
        }),
  };
};

export type UpgradePolicy = NonNullable<ServiceDataVersion["series"]>["upgrade"];

/** A service whose contract mount is a data store, applied with the `image` version. */
export const versionedService = (
  base: ServicePlan,
  input: { readonly image: string; readonly store?: string; readonly upgrade?: UpgradePolicy },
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
        imageVersion: { env: "MARIADB_VERSION", pattern: String.raw`^(?:\d+:)?(\d+\.\d+)` },
        image: input.image,
        imageId: imageIdOf(input.image),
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
  upgrade: UpgradePolicy = "in-place",
): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: { ...plan.services, [base.name]: versionedService(base, { image, upgrade }) },
    stores: [...plan.stores, { kind: "data", scope: "service", name: store }],
    primaryService: plan.primaryService,
  });

/** The same plan as the planner makes it, before any image is read. */
export const unstamped = (plan: AppPlan): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(
      Object.entries(plan.services).map(([name, service]) => {
        if (service.dataVersion?.series === undefined) return [name, service];
        const { image: _image, imageId: _imageId, ...series } = service.dataVersion.series;
        return [name, { ...service, dataVersion: { ...service.dataVersion, series } }];
      }),
    ),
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
    imageIdentity: plan.services[service]?.dataVersion?.series?.imageId ?? digest,
    publications: { status: "unknown" },
    // Long enough ago that a start has no settling time left to wait for.
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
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
