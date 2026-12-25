import { selectVersionThen } from "@lando/container-runtime/data-version-diagnostic";
import { confirmedSeries, snapshotDataSeries } from "@lando/container-runtime/snapshot-data-series";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { type SnapshotInfo, type VolumeRef, compareDataSeries } from "@lando/sdk/schema";
import { Effect } from "effect";

import type { SqlRecoveryContext } from "./recovery.ts";
import type { RestoreMatch } from "./restore-data-series.ts";

export const requireRestoreVolumeIdentity = (input: {
  readonly source: SnapshotInfo | undefined;
  readonly service: string;
  readonly volumeInstanceId: string | undefined;
  readonly volume: VolumeRef;
}): Effect.Effect<void, SqlRecoveryUnavailableError> =>
  input.source?.metadata?.volumeInstanceId === input.volumeInstanceId &&
  input.source?.store.app === input.volume.app &&
  input.source.store.store === input.volume.store
    ? Effect.void
    : Effect.fail(
        new SqlRecoveryUnavailableError({
          message: `Snapshot ${input.source?.id ?? "(missing)"} was taken from a different ${input.service} data volume.`,
          service: input.service,
          reason: "A snapshot restores only into the data volume it came from.",
          remediation: `Import a dump instead with \`lando db:import <dump> --service ${input.service}\`.`,
        }),
      );

const hasCompatibleOwner = (source: SnapshotInfo, context: SqlRecoveryContext): boolean =>
  source.metadata?.family === context.metadata.family &&
  source.metadata.service === context.metadata.service &&
  source.owner.ownerKey === context.owner.ownerKey &&
  source.owner.appRoot === context.owner.appRoot;

export const requireSeedCompatibleSnapshot = (
  source: SnapshotInfo | undefined,
  context: SqlRecoveryContext,
): Effect.Effect<void, SqlRecoveryUnavailableError> => {
  const metadata = source?.metadata;
  return source !== undefined &&
    hasCompatibleOwner(source, context) &&
    metadata?.version !== undefined &&
    metadata.imageIdentity !== undefined &&
    context.metadata.version !== undefined &&
    context.metadata.imageIdentity !== undefined &&
    metadata.version === context.metadata.version &&
    metadata.imageIdentity === context.metadata.imageIdentity
    ? Effect.void
    : Effect.fail(
        new SqlRecoveryUnavailableError({
          message: `Snapshot ${source?.id ?? "(missing)"} can't be used for ${context.metadata.service}.`,
          service: context.metadata.service,
          reason:
            "It must come from this app and service, and from the same database version and image that runs now.",
          remediation:
            "Choose a snapshot that matches, or move the data with `lando db:export` and `lando db:import`.",
        }),
      );
};

export const requireRestoreCompatibleSnapshot = (
  source: SnapshotInfo | undefined,
  context: SqlRecoveryContext,
  match: RestoreMatch,
) =>
  (match.kind === "exact"
    ? requireSeedCompatibleSnapshot(source, context).pipe(
        Effect.catch((error) =>
          Effect.fail(
            source === undefined || !match.takesAnySeries || !hasCompatibleOwner(source, context)
              ? error
              : new SqlRecoveryUnavailableError({
                  service: error.service,
                  message: error.message,
                  reason: error.reason,
                  remediation: `If ${error.service} is set to the version that the snapshot holds, run \`lando db:restore ${source.id} --service ${error.service} --any-series\`.`,
                }),
          ),
        ),
      )
    : Effect.suspend(() => {
        const { service, family } = context.metadata;
        const { desiredSeries } = match.plan;
        const id = source?.id ?? "(missing)";
        const resolved = snapshotDataSeries(source?.metadata, desiredSeries.depth);
        const refuse = (message: string, reason: string, remediation: string) =>
          Effect.fail(new SqlRecoveryUnavailableError({ message, service, reason, remediation }));
        if (
          source === undefined ||
          !hasCompatibleOwner(source, context) ||
          (resolved?.label !== undefined && resolved.label !== desiredSeries.label)
        )
          return refuse(
            `Snapshot ${id} belongs to a different app, service, or database.`,
            "A snapshot restores only into the app, service, and kind of database it was taken from.",
            `Run \`lando db:snapshots --service ${service}\` and choose one of its snapshots.`,
          );
        const { anySeries, image, label, versionSource } = desiredSeries;
        // `planSeriesRestore` already refused an unknown version without the flag.
        if (anySeries || image === undefined) return Effect.void;
        const restore = `lando db:restore ${id} --service ${service}`;
        const series = confirmedSeries(resolved);
        const order =
          series === undefined ? undefined : compareDataSeries(series, image, desiredSeries.depth);
        if (order === 0) return Effect.void;
        if (series === undefined || order === undefined)
          return refuse(
            `Lando can't confirm which ${desiredSeries.label} version snapshot ${id} holds.`,
            "Its files didn't show their version when the snapshot was taken.",
            `If you have checked that it holds ${label} ${image} data, run \`${restore} --any-series\`.`,
          );
        const built = versionSource.key === "build";
        const step = selectVersionThen(service, versionSource, { family, label }, series);
        return refuse(
          `Snapshot ${id} holds ${label} ${series} data, but ${service} ${built ? "last ran" : "is set to"} ${label} ${image}.`,
          built
            ? "The Dockerfile's version must match the snapshot, and Lando learns it only by building it. Nothing was changed."
            : "The database version in the Landofile must match the snapshot. Nothing was changed.",
          `${step.charAt(0).toUpperCase()}${step.slice(1)} \`${restore}${built ? " --any-series" : ""}\`.`,
        );
      })
  ).pipe(
    Effect.andThen(() =>
      requireRestoreVolumeIdentity({
        source,
        service: context.metadata.service,
        volumeInstanceId: context.metadata.volumeInstanceId,
        volume: context.volume,
      }),
    ),
  );
