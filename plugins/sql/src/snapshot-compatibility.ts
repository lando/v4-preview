import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { type SnapshotInfo, type VolumeRef, compareDataSeries } from "@lando/sdk/schema";
import { Effect } from "effect";

import type { SqlRecoveryContext } from "./recovery.ts";
import {
  type DesiredSeriesCheck,
  confirmedSeries,
  selectVersionCommand,
  snapshotDataSeries,
} from "./restore-data-series.ts";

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
  desiredSeries?: DesiredSeriesCheck,
) =>
  (desiredSeries === undefined
    ? requireSeedCompatibleSnapshot(source, context)
    : Effect.suspend(() => {
        const { service, family } = context.metadata;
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
        if (desiredSeries.anySeries) return Effect.void;
        const restore = `lando db:restore ${id} --service ${service}`;
        const series = confirmedSeries(resolved);
        const order =
          series === undefined
            ? undefined
            : compareDataSeries(series, desiredSeries.image, desiredSeries.depth);
        if (order === 0) return Effect.void;
        if (series === undefined || order === undefined)
          return refuse(
            `Lando can't confirm which ${desiredSeries.label} version snapshot ${id} holds.`,
            "Its files didn't show their version when the snapshot was taken.",
            `If you have checked that it holds ${desiredSeries.label} ${desiredSeries.image} data, run \`${restore} --any-series\`.`,
          );
        return refuse(
          `Snapshot ${id} holds ${desiredSeries.label} ${series} data, but ${service} is set to ${desiredSeries.label} ${desiredSeries.image}.`,
          "The database version in the Landofile must match the snapshot. Nothing was changed.",
          `Run \`${selectVersionCommand(service, desiredSeries.versionSource, family, series)}\`, then \`${restore}\`.`,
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
