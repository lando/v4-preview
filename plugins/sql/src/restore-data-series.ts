import { type VersionSource, selectVersionCommand } from "@lando/container-runtime/data-version-diagnostic";
import {
  confirmedSeries,
  seriesOfVersion,
  snapshotDataSeries,
} from "@lando/container-runtime/snapshot-data-series";
import { causeRemediation } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import {
  type ServiceDataVersion,
  type SnapshotInfo,
  type SnapshotMetadata,
  canonicalImageReference,
  compareDataSeries,
  sameImageReference,
} from "@lando/sdk/schema";
import { Effect } from "effect";

import type { SqlCommandDeps } from "./command-types.ts";
import type { SqlFamily } from "./families.ts";
import type { UndoPrerequisite } from "./schemas.ts";
import type { SqlPlanService } from "./views.ts";

export type DesiredSeriesCheck = {
  readonly label: string;
  /** The version the service is set to, or last ran when only a build can tell. Undefined when unknown. */
  readonly image: string | undefined;
  readonly depth: 1 | 2;
  readonly anySeries: boolean;
  readonly versionSource: VersionSource;
};

export type SeriesRestorePlan = {
  readonly service: string;
  readonly contract: ServiceDataVersion;
  readonly appliedDataVersion?: NonNullable<SnapshotMetadata["dataVersion"]>;
  readonly desiredSeries: DesiredSeriesCheck;
  readonly restoredSeries: string | undefined;
  /** Empty when the user has to edit a Dockerfile first. */
  readonly startCommands: ReadonlyArray<string>;
  /** The server version the snapshot recorded, when one was running at capture. */
  readonly snapshotVersion?: string;
  readonly desiredImage?: string;
  readonly appliedImage?: string;
};

/** Whether the restored data is known to be of the series the applied plan records. */
export const restoresAppliedSeries = ({
  restoredSeries,
  appliedDataVersion,
  desiredSeries,
}: SeriesRestorePlan): boolean =>
  restoredSeries !== undefined &&
  appliedDataVersion !== undefined &&
  compareDataSeries(restoredSeries, appliedDataVersion.series, desiredSeries.depth) === 0;

/** What to do about a database that a restore left stopped. */
export const startAfterRestore = ({
  service,
  restoredSeries,
  startCommands,
  desiredSeries,
}: SeriesRestorePlan): string => {
  if (restoredSeries === undefined)
    return `Lando could not confirm which database version this data is from. Set ${service} to that version, then run \`lando start\`.`;
  if (startCommands.length === 0)
    return `Check that the Dockerfile of ${service} selects ${desiredSeries.label} ${restoredSeries}, then run \`lando start\`.`;
  return `Run ${startCommands.map((command) => `\`${command}\``).join(", then ")} to start the database${startCommands.length === 1 ? "" : ` on version ${restoredSeries}`}.`;
};

/** Series depth for listing, where no service contract is at hand. Undefined: only the same image restores it. */
export const familySeriesDepth = (family: string): 1 | 2 | undefined =>
  family === "mysql" || family === "mariadb" ? 2 : family === "postgres" ? 1 : undefined;

/** `8.0.46` from `8.0.46-debian` or `10.11.8-MariaDB`. A version without a patch, such as `8.0`, has none. */
const exactPatch = (version: string | undefined): string | undefined =>
  /^\d+\.\d+\.\d+(?=$|[^\d.])/u.exec(version?.trim() ?? "")?.[0];

const imagePatch = (image: string | undefined): string | undefined =>
  image === undefined ? undefined : exactPatch(/:([^:@/]+)$/u.exec(canonicalImageReference(image))?.[1]);

/** Whether a server is an older patch of the snapshot's own series. Unknown patches are never older. */
const isOlderPatch = (server: string | undefined, snapshot: string | undefined): boolean => {
  if (server === undefined || snapshot === undefined || compareDataSeries(server, snapshot, 2) !== 0)
    return false;
  return BigInt(server.split(".")[2] ?? "0") < BigInt(snapshot.split(".")[2] ?? "0");
};

/** The patch and series of the server in the current container. */
const containerServer = (input: {
  readonly runningVersion: string | undefined;
  readonly appliedImage: string | undefined;
  readonly appliedSeries: string | undefined;
  readonly depth: 1 | 2;
}) => ({
  patch: exactPatch(input.runningVersion) ?? imagePatch(input.appliedImage),
  series: seriesOfVersion(input.runningVersion, input.depth) ?? input.appliedSeries,
});

/** Whether the current container is known to open data whose files record `onDisk`. */
export const containerOpens = (input: {
  readonly onDisk: string;
  readonly service: SqlPlanService;
  readonly family: SqlFamily;
  readonly depth: 1 | 2;
  readonly runningVersion: string | undefined;
}): boolean => {
  const { onDisk, service, family, depth } = input;
  const { patch, series } = containerServer({
    ...input,
    appliedImage: service.image,
    appliedSeries: service.dataVersion?.series?.image,
  });
  if (series === undefined || compareDataSeries(series, onDisk, depth) !== 0) return false;
  if (family === "postgres") return true;
  const needed = exactPatch(onDisk);
  return patch !== undefined && needed !== undefined && !isOlderPatch(patch, needed);
};

/**
 * Decides which server opens the restored data: the running container when it can, otherwise the one
 * the Landofile selects. Refuses when that server is known to be an older MySQL or MariaDB patch.
 * Succeeds with whether to resume the container.
 */
export const planRestoreResume = (input: {
  readonly source: SnapshotInfo;
  readonly service: string;
  readonly family: SqlFamily;
  readonly plan: SeriesRestorePlan;
  readonly running: boolean;
  readonly runningVersion: string | undefined;
}): Effect.Effect<boolean, SqlRecoveryUnavailableError> => {
  const { source, service, family, plan, running, runningVersion } = input;
  const { restoredSeries, desiredImage, appliedImage } = plan;
  const { depth, label } = plan.desiredSeries;
  // PostgreSQL opens data from any minor release of the same major version.
  const snapshotPatch = family === "postgres" ? undefined : exactPatch(plan.snapshotVersion);
  const { patch: containerPatch, series: containerSeries } = containerServer({
    runningVersion,
    appliedImage,
    appliedSeries: plan.appliedDataVersion?.series,
    depth,
  });
  const containerIsOlder = isOlderPatch(containerPatch, snapshotPatch);
  const sameSeries =
    restoredSeries !== undefined &&
    containerSeries !== undefined &&
    compareDataSeries(restoredSeries, containerSeries, depth) === 0;
  if (running && sameSeries && !containerIsOlder) return Effect.succeed(true);

  const refuse = (server: string | undefined, fix: string) =>
    Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `Snapshot ${source.id} holds ${label} ${snapshotPatch} data, but ${service} runs ${label} ${server}.`,
        service,
        reason: `${label} can't always open data from a newer release. Nothing was changed.`,
        remediation: `Run \`${fix}\`, then \`lando db:restore ${source.id} --service ${service}\`.`,
      }),
    );
  const desiredPatch = imagePatch(desiredImage);
  if (isOlderPatch(desiredPatch, snapshotPatch))
    return refuse(
      desiredPatch,
      selectVersionCommand(service, { key: "image", image: desiredImage }, family, `${snapshotPatch}`),
    );
  const sameImage =
    desiredImage !== undefined &&
    appliedImage !== undefined &&
    sameImageReference(desiredImage, appliedImage);
  if (running && sameSeries && desiredPatch === undefined && sameImage)
    return refuse(containerPatch, `lando rebuild --service ${service}`);
  return Effect.succeed(false);
};

export const undoPrerequisiteFor = (input: {
  readonly serviceName: string;
  readonly family: SqlFamily;
  readonly desiredSeries: DesiredSeriesCheck;
  readonly restoredSeries: string | undefined;
  readonly undoMetadata: SnapshotMetadata | undefined;
}): UndoPrerequisite | undefined => {
  const { serviceName, family, desiredSeries, restoredSeries, undoMetadata } = input;
  const { versionSource, image, depth } = desiredSeries;
  const resolved = snapshotDataSeries(undoMetadata, depth);
  const series = confirmedSeries(resolved);
  if (series === undefined) return { verified: false, step: "verify-data-series" };
  // What a Dockerfile selects, or an image Lando could not read, is best told by the data now in place.
  const selected = versionSource.key === "build" || image === undefined ? restoredSeries : image;
  if (selected !== undefined && compareDataSeries(series, selected, depth) === 0) return undefined;
  return {
    verified: true,
    step: "select-data-series",
    series,
    ...(versionSource.key === "build"
      ? {}
      : { command: selectVersionCommand(serviceName, versionSource, family, series) }),
  };
};

/** What the snapshot is compared by: the version it holds, or else the exact image that took it. */
export type RestoreMatch =
  | { readonly kind: "series"; readonly plan: SeriesRestorePlan }
  | {
      readonly kind: "exact";
      /** Whether `--any-series` can restore it without that image. */
      readonly takesAnySeries: boolean;
    };

export const planSeriesRestore = Effect.fn("Sql.planSeriesRestore")(function* (input: {
  readonly source: SnapshotInfo;
  readonly service: SqlPlanService;
  readonly desiredDataVersion: SqlCommandDeps["desiredDataVersion"];
  readonly desiredImageRef?: SqlCommandDeps["desiredImageRef"];
  readonly anySeries: boolean;
  /** What the Landofile sets. The plan carries an image either way. */
  readonly versionKey: VersionSource["key"];
}): Effect.fn.Return<RestoreMatch, SqlRecoveryUnavailableError> {
  const restoreAnyway = `lando db:restore ${input.source.id} --service ${input.service.name} --any-series`;
  const { service, source, desiredDataVersion, desiredImageRef, anySeries, versionKey } = input;
  const metadata = source.metadata;
  if (metadata === undefined) return { kind: "exact", takesAnySeries: false };
  const desired = yield* (desiredDataVersion?.(service.name, "missing") ?? Effect.succeed(undefined)).pipe(
    Effect.catch(({ contract, ref, cause }) =>
      anySeries
        ? Effect.succeed(contract)
        : Effect.fail(
            new SqlRecoveryUnavailableError({
              service: service.name,
              message: `Lando could not get ${ref} to check which version ${service.name} is set to.`,
              reason: cause.message,
              remediation: `${causeRemediation(cause) ?? "Check network access to the container registry, then retry."} If you know that ${service.name} is set to the version of the snapshot, run \`${restoreAnyway}\`.`,
              cause,
            }),
          ),
    ),
  );
  const applied = service.dataVersion;
  const depth = desired?.series?.depth ?? applied?.series?.depth;
  const resolved = snapshotDataSeries(metadata, depth);
  const recordsSeries =
    metadata.capture === "offline-volume" ||
    metadata.dataVersion !== undefined ||
    metadata.version === undefined ||
    metadata.recoveryReason === "upgrade";
  const knowsVersion = desired?.series?.image !== undefined;
  // Without a series on both sides there is nothing to compare but the exact image.
  if (!recordsSeries && (resolved === undefined || (!knowsVersion && !anySeries && versionKey !== "build")))
    return { kind: "exact", takesAnySeries: desired?.series !== undefined && resolved !== undefined };

  const current = applied?.series;
  const requested = desired?.series;
  const appliedMismatch =
    applied !== undefined &&
    (desired === undefined ||
      requested === undefined ||
      applied.target !== desired.target ||
      (current !== undefined && current.depth !== requested.depth) ||
      applied.label !== desired.label ||
      (resolved?.label !== undefined && resolved.label !== applied.label));
  if (
    desired === undefined ||
    requested === undefined ||
    appliedMismatch ||
    (resolved?.label !== undefined && resolved.label !== desired.label)
  ) {
    return yield* new SqlRecoveryUnavailableError({
      service: service.name,
      message: `Lando can't match snapshot ${source.id} to ${service.name}.`,
      reason:
        "The snapshot, the database as it last ran, and the Landofile must name the same kind of database and the same data directory.",
      remediation:
        "Set the database type and version that the snapshot was taken from in the Landofile, then retry.",
    });
  }
  if (requested.image === undefined && !anySeries)
    return yield* new SqlRecoveryUnavailableError({
      service: service.name,
      message: `Lando can't tell which ${desired.label} version ${service.name} is set to.`,
      reason:
        versionKey === "build"
          ? "Its Dockerfile decides that, and Lando has no image of it that ran."
          : "Its image does not say which version it has.",
      remediation: `${resolved === undefined ? "Check" : `The snapshot holds ${desired.label} ${resolved.series} data. Check`} that ${service.name} is set to the same version, then run \`${restoreAnyway}\`.`,
    });
  const verifiedSeries = confirmedSeries(resolved);
  const matchesDesired =
    verifiedSeries !== undefined &&
    requested.image !== undefined &&
    compareDataSeries(verifiedSeries, requested.image, requested.depth) === 0;
  const desiredImage = yield* desiredImageRef?.(service.name) ?? Effect.succeed(undefined);
  const versionSource: VersionSource =
    versionKey === "build" ? { key: versionKey } : { key: versionKey, image: desiredImage };
  const wanted = resolved?.series ?? requested.image;
  const startCommands =
    matchesDesired || wanted === undefined
      ? ["lando start"]
      : versionSource.key === "build"
        ? []
        : [selectVersionCommand(service.name, versionSource, metadata.family, wanted), "lando start"];
  return {
    kind: "series",
    plan: {
      service: service.name,
      contract: desired,
      ...(applied !== undefined && current?.image !== undefined
        ? {
            appliedDataVersion: {
              label: applied.label,
              series: current.image,
              source: "applied-plan" as const,
            },
          }
        : {}),
      desiredSeries: {
        label: desired.label,
        image: requested.image,
        depth: requested.depth,
        anySeries,
        versionSource,
      },
      restoredSeries: verifiedSeries,
      startCommands,
      ...(metadata.version === undefined ? {} : { snapshotVersion: metadata.version }),
      ...(desiredImage === undefined ? {} : { desiredImage }),
      ...(service.image === undefined ? {} : { appliedImage: service.image }),
    },
  };
});
