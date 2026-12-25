import type { SnapshotMetadata } from "@lando/sdk/schema";

/** `server-version` is what the running server reported at capture, not a record read from its files. */
export type SnapshotDataSeries = {
  readonly series: string;
  readonly source: NonNullable<SnapshotMetadata["dataVersion"]>["source"] | "server-version";
  readonly label?: string;
};

export const seriesOfVersion = (
  version: string | undefined,
  depth: 1 | 2 | undefined,
): string | undefined => {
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
