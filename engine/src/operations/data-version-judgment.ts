import type { DataVersionRead } from "@lando/container-runtime/data-version-records";
import { type ServiceDataVersionFinding, compareDataSeries } from "@lando/sdk/schema";
import type { DataVersionSeries } from "./data-version-types.ts";

/** What showed a version: the records on the volume, or a healthy server running the exact applied image. */
export type DataVersionEvidence = "record" | "running-image";

/** What opening the data with the desired image means. */
export type DataVersionVerdict =
  | { readonly kind: "current" }
  | { readonly kind: "upgrade"; readonly from: string; readonly source: DataVersionEvidence }
  /** Only the applied series says this is an upgrade. `reason` is why the data itself could not. */
  | {
      readonly kind: "upgrade";
      readonly from: string;
      readonly source: "applied-plan";
      readonly reason: string;
    }
  | {
      readonly kind: "refuse";
      readonly finding: ServiceDataVersionFinding & { readonly imageVersion: string };
    }
  | { readonly kind: "unverified"; readonly reason: string };

/**
 * The one judgment of a version read, whatever state the container is in. `empty` means that there is
 * no data; a caller that only knows a record is missing passes `unavailable`. `appliedSeries` is the
 * series Lando last knew for the data. It can establish an upgrade, but never refuse one.
 */
export const judgeDataVersion = (input: {
  readonly read: DataVersionRead;
  readonly evidence: DataVersionEvidence;
  readonly appliedSeries: string | undefined;
  readonly series: Pick<DataVersionSeries, "image" | "depth" | "upgrade">;
}): DataVersionVerdict => {
  const { read, evidence, appliedSeries } = input;
  const { image: to, depth, upgrade } = input.series;
  const compareTo = (version: string | undefined) =>
    version === undefined || to === undefined ? undefined : compareDataSeries(version, to, depth);
  const unproven = (reason: string): DataVersionVerdict =>
    appliedSeries !== undefined && upgrade === "in-place" && compareTo(appliedSeries) === -1
      ? { kind: "upgrade", from: appliedSeries, source: "applied-plan", reason }
      : { kind: "unverified", reason };
  switch (read.kind) {
    case "empty":
      return { kind: "current" };
    case "unavailable":
      return unproven(read.reason);
    case "verified":
    case "floor": {
      const comparison = compareTo(read.version);
      if (comparison === undefined || to === undefined)
        return unproven("the recorded version could not be compared to the desired series");
      if (comparison === 1 || (comparison === -1 && upgrade === "unsupported"))
        return {
          kind: "refuse",
          finding: {
            direction: comparison === 1 ? "downgrade" : "upgrade",
            evidence,
            dataVersion: read.version,
            imageVersion: to,
          },
        };
      // A floor can prove data too new, never that it matches.
      if (read.kind === "floor")
        return unproven("an interrupted upgrade left conflicting version records on disk");
      return comparison === 0
        ? { kind: "current" }
        : { kind: "upgrade", from: read.version, source: evidence };
    }
    default:
      return read satisfies never;
  }
};
