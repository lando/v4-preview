import { confirmedSeries, snapshotDataSeries } from "@lando/container-runtime/snapshot-data-series";
import { type ServiceDataVersion, type SnapshotMetadata, compareDataSeries } from "@lando/sdk/schema";
import { recoveryUnavailable } from "./runtime-observation.ts";

/** A disk-only checkpoint has no observed server version to use for an exact-image restore. */
export const matchesCheckpointSeries = (
  metadata: SnapshotMetadata,
  contract: ServiceDataVersion | undefined,
): boolean => {
  const series = contract?.series;
  const source = snapshotDataSeries(metadata, series?.depth);
  const version = confirmedSeries(source);
  return (
    series?.image !== undefined &&
    version !== undefined &&
    (source?.label === undefined || source.label === contract?.label) &&
    compareDataSeries(version, series.image, series.depth) === 0
  );
};

export const unavailableCheckpointVersion = (service: string) =>
  recoveryUnavailable(
    service,
    "No server version was observed and the database files cannot be matched to the applied image series.",
    `Check that the configured image can open ${service}'s data, then run \`lando start\` so Lando can read the server version before retrying.`,
  );
