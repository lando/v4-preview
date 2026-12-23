import { dataVersionRemediation } from "@lando/container-runtime/data-version-diagnostic";
import { ServiceDataVersionError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ServiceDataVersion,
  type ServiceDataVersionFinding,
  type ServiceName,
  type ServicePlan,
  type SnapshotId,
  type VolumeMountPlan,
  compareDataSeries,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { DataMover } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

export const restoreCommand = (id: SnapshotId, service: ServiceName) =>
  `lando db:restore ${id} --service ${service}`;

export const warnDatabaseVersionUnverified = Effect.fnUntraced(function* (
  service: ServiceName,
  reason: string,
  warned?: Set<ServiceName>,
) {
  if (warned?.has(service)) return;
  warned?.add(service);
  yield* publishCommandWarnings([
    {
      code: "LANDO_DATABASE_VERSION_UNVERIFIED",
      message: `The database version for ${service} could not be verified: ${reason}.`,
      remediation: `Check that the existing data matches the version selected in \`services.${service}.type\`.`,
      context: { service: String(service), reason },
    },
  ]);
});

const upgradeRestoreRemediation = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
  readonly store: string;
  readonly label: string;
  readonly depth: 1 | 2;
  readonly series: string;
  readonly family: string | undefined;
  readonly generation: string | undefined;
}) {
  const mover = yield* Effect.serviceOption(DataMover);
  if (Option.isNone(mover) || input.family === undefined || input.generation === undefined) return undefined;
  const owner = planAppIdentity(input.plan);
  const snapshots = yield* mover.value
    .listSnapshots({
      app: planDataId(input.plan),
      ownerKey: owner.ownerKey,
      store: input.store,
      service: input.service,
    })
    .pipe(Effect.catch(() => Effect.succeed([])));
  const match = snapshots.findLast(
    ({ metadata, sourceVolumeGeneration }) =>
      metadata?.recoveryReason === "upgrade" &&
      metadata.family === input.family &&
      (sourceVolumeGeneration ?? metadata.volumeInstanceId) === input.generation &&
      metadata.dataVersion?.label === input.label &&
      metadata.dataVersion.source !== "applied-plan" &&
      compareDataSeries(metadata.dataVersion.series, input.series, input.depth) === 0,
  );
  return match === undefined
    ? undefined
    : `To roll back, run \`${restoreCommand(match.id, input.service)}\`, then \`lando start\`.`;
});

const containerUnchangedText = (state: "running" | "stopped" | "absent"): string => {
  switch (state) {
    case "running":
      return "the previous container is still running unchanged";
    case "stopped":
      return "the previous container was not replaced";
    case "absent":
      return "no container was created or replaced";
    default:
      return state satisfies never;
  }
};

export const refuseDataVersion = Effect.fnUntraced(function* (input: {
  readonly desired: AppPlanBase;
  readonly appliedPlan?: AppPlanBase | undefined;
  readonly service: ServicePlan & { readonly dataVersion: ServiceDataVersion };
  readonly mount: VolumeMountPlan;
  readonly providerId: string;
  readonly finding: ServiceDataVersionFinding & { readonly imageVersion: string };
  readonly generation: string | undefined;
  readonly containerState: "running" | "stopped" | "absent";
}) {
  const { desired, appliedPlan, service, mount, providerId, finding, generation } = input;
  const { label, series } = service.dataVersion;
  const { dataVersion: from, imageVersion: to } = finding;
  const lookupPlan = appliedPlan ?? desired;
  const applied = appliedPlan?.services[service.name];
  const data =
    finding.evidence === "running-image"
      ? `data last opened by ${label} ${from}`
      : `data with recorded ${label} version ${from}`;
  const restore =
    // `db:restore` needs the database container.
    finding.direction === "downgrade" && input.containerState !== "absent" && series !== undefined
      ? yield* upgradeRestoreRemediation({
          plan: lookupPlan,
          service: service.name,
          store: mount.store,
          label,
          depth: series.depth,
          series: to,
          family: service.connection?.family,
          generation,
        })
      : undefined;
  const unchanged = containerUnchangedText(input.containerState);
  return yield* new ServiceDataVersionError({
    app: desired.name,
    service: service.name,
    providerId,
    image: service.artifact?.kind === "ref" ? service.artifact.ref : to,
    ...(applied?.artifact?.kind === "ref" ? { appliedImage: applied.artifact.ref } : {}),
    dataVersion: finding,
    message: `Service ${service.name}: ${unchanged}. ${label} ${to} cannot open ${data}.`,
    remediation: [restore, dataVersionRemediation(desired, service, { finding })].filter(Boolean).join(" "),
  });
});
