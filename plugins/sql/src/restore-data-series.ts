import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import {
  type ServiceDataVersion,
  type SnapshotInfo,
  type SnapshotMetadata,
  canonicalImageReference,
  compareDataSeries,
  imageReferenceWithVersion,
  sameImageReference,
} from "@lando/sdk/schema";
import { Effect } from "effect";

import type { SqlCommandDeps } from "./command-types.ts";
import type { SqlFamily } from "./families.ts";
import type { UndoPrerequisite } from "./schemas.ts";
import type { SqlPlanService } from "./views.ts";

/** `server-version` is what the running server reported at capture, not a record read from its files. */
export type SnapshotDataSeries = {
  readonly series: string;
  readonly source: NonNullable<SnapshotMetadata["dataVersion"]>["source"] | "server-version";
  readonly label?: string;
};

/** The service key that decides which version of the database runs, and the image it selects now. */
export type VersionSource = { readonly key: "image" | "type"; readonly image: string | undefined };

/**
 * An authored image keeps its registry and variant: PostgreSQL text indexes built on Alpine can be wrong
 * on Debian. A tag that names no version has no series to compare, so it never gets this far.
 */
export const selectVersionCommand = (
  service: string,
  { key, image }: VersionSource,
  family: string,
  version: string,
): string => {
  const variant =
    key === "type" || image === undefined ? undefined : imageReferenceWithVersion(image, version);
  return `lando app:config:set services.${service}.${key} ${variant ?? `${family}:${version}`}`;
};

export type DesiredSeriesCheck = {
  readonly label: string;
  readonly image: string;
  readonly depth: 1 | 2;
  readonly anySeries: boolean;
  readonly versionSource: VersionSource;
};

export type SeriesRestorePlan = {
  readonly contract: ServiceDataVersion;
  readonly appliedDataVersion?: NonNullable<SnapshotMetadata["dataVersion"]>;
  readonly desiredSeries: DesiredSeriesCheck;
  readonly restoredSeries: string | undefined;
  readonly startCommands: ReadonlyArray<string>;
  /** The server version the snapshot recorded, when one was running at capture. */
  readonly snapshotVersion?: string;
  readonly desiredImage?: string;
  readonly appliedImage?: string;
};

/** What to do about a database that a restore left stopped. */
export const startAfterRestore = ({ restoredSeries, startCommands }: SeriesRestorePlan): string =>
  restoredSeries === undefined
    ? "Verify the restored data series and pin it in the Landofile before running `lando start`."
    : `Run ${startCommands.map((command) => `\`${command}\``).join(", then ")} to start the database on the restored series.`;

/** Series depth for listing, where no service contract is at hand. Undefined: only the same image restores it. */
export const familySeriesDepth = (family: string): 1 | 2 | undefined =>
  family === "mysql" || family === "mariadb" ? 2 : family === "postgres" ? 1 : undefined;

const seriesOfVersion = (version: string | undefined, depth: 1 | 2 | undefined): string | undefined => {
  const parts = /^\d+(?:\.\d+)*/u.exec(version?.trim() ?? "")?.[0].split(".");
  return parts === undefined || depth === undefined || parts.length < depth
    ? undefined
    : parts.slice(0, depth).join(".");
};

export const snapshotDataSeries = (
  metadata: SnapshotMetadata | undefined,
  depth: 1 | 2 | undefined,
): SnapshotDataSeries | undefined => {
  if (metadata?.dataVersion !== undefined) return metadata.dataVersion;
  const series = seriesOfVersion(metadata?.version, depth);
  return series === undefined ? undefined : { series, source: "server-version" };
};

/** The snapshot's series unless only the applied plan vouches for it. */
export const confirmedSeries = (resolved: SnapshotDataSeries | undefined): string | undefined =>
  resolved?.source === "applied-plan" ? undefined : resolved?.series;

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
  readonly undoMetadata: SnapshotMetadata | undefined;
}): UndoPrerequisite | undefined => {
  const { serviceName, family, desiredSeries, undoMetadata } = input;
  const resolved = snapshotDataSeries(undoMetadata, desiredSeries.depth);
  const series = confirmedSeries(resolved);
  if (series === undefined) return { verified: false, step: "verify-data-series" };
  if (compareDataSeries(series, desiredSeries.image, desiredSeries.depth) === 0) {
    return undefined;
  }
  return {
    verified: true,
    step: "select-data-series",
    series,
    command: selectVersionCommand(serviceName, desiredSeries.versionSource, family, series),
  };
};

export const planSeriesRestore = Effect.fn("Sql.planSeriesRestore")(function* (input: {
  readonly source: SnapshotInfo;
  readonly service: SqlPlanService;
  readonly desiredDataVersion: SqlCommandDeps["desiredDataVersion"];
  readonly desiredImageRef?: SqlCommandDeps["desiredImageRef"];
  readonly anySeries: boolean;
  /** `image` when the Landofile sets one. The plan carries an image either way. */
  readonly versionKey: VersionSource["key"];
}): Effect.fn.Return<SeriesRestorePlan | undefined, SqlRecoveryUnavailableError> {
  const { service, source, desiredDataVersion, desiredImageRef, anySeries, versionKey } = input;
  const metadata = source.metadata;
  if (metadata === undefined) return undefined;
  const desired = yield* desiredDataVersion?.(service.name) ?? Effect.succeed(undefined);
  const applied = service.dataVersion;
  const depth = desired?.series?.depth ?? applied?.series?.depth;
  const resolved = snapshotDataSeries(metadata, depth);
  const recordsSeries =
    metadata.capture === "offline-volume" ||
    metadata.dataVersion !== undefined ||
    metadata.version === undefined ||
    metadata.recoveryReason === "upgrade";
  // Without a series on both sides there is nothing to compare but the exact image.
  if (!recordsSeries && (desired?.series?.image === undefined || resolved === undefined)) return undefined;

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
    requested?.image === undefined ||
    appliedMismatch ||
    (resolved?.label !== undefined && resolved.label !== desired.label)
  ) {
    return yield* new SqlRecoveryUnavailableError({
      service: service.name,
      message: `Cannot prove the database series for snapshot ${source.id}.`,
      reason:
        "The snapshot, applied service, and Landofile must identify the same database family and data mount.",
      remediation:
        "Use the original database service and select the snapshot's series in the Landofile, then retry.",
    });
  }
  const verifiedSeries = confirmedSeries(resolved);
  const matchesDesired =
    verifiedSeries !== undefined && compareDataSeries(verifiedSeries, requested.image, requested.depth) === 0;
  const desiredImage = yield* desiredImageRef?.(service.name) ?? Effect.succeed(undefined);
  const versionSource: VersionSource = { key: versionKey, image: desiredImage };
  const pin = selectVersionCommand(
    service.name,
    versionSource,
    metadata.family,
    resolved?.series ?? requested.image,
  );
  return {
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
    startCommands: matchesDesired ? ["lando start"] : [pin, "lando start"],
    ...(metadata.version === undefined ? {} : { snapshotVersion: metadata.version }),
    ...(desiredImage === undefined ? {} : { desiredImage }),
    ...(service.image === undefined ? {} : { appliedImage: service.image }),
  };
});
