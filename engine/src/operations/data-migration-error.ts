import { ServiceDataMigrationError } from "@lando/sdk/errors";
import type { DataUpgrade } from "./data-version-types.ts";

type DataState = ServiceDataMigrationError["dataState"];

/** What Lando itself found wrong. A command reports its own codes, which the contract declares. */
export type MigrationProblem =
  | "volume-subpath"
  | "staging-unsupported"
  | "volume-missing"
  | "volume-replaced"
  | "volume-in-use"
  | "old-image-unavailable"
  | "data-mover-unavailable"
  | "storage-unproven"
  | "container-unobserved"
  | "container-not-ready"
  | "data-version-unknown"
  | "helper-image-unavailable"
  | "no-disk-space"
  | "mounted-file-unavailable"
  | "migration-record-failed"
  | "data-read-failed"
  | "data-write-failed"
  | "replace-failed";

const dataSentence = (state: DataState, { label, from, to }: DataUpgrade): string => {
  switch (state) {
    case "unchanged":
      return "The data is unchanged.";
    case "unknown":
      return `The volume still holds all of the ${label} ${from} data or already holds all of the ${label} ${to} data; Lando finds out which on the next start.`;
    case "moved":
      return `The data was already moved to ${label} ${to}.`;
    default:
      return state satisfies never;
  }
};

export const migrationError = (
  app: string,
  upgrade: DataUpgrade,
  failure: {
    readonly problem: string;
    readonly remediation: string;
    readonly dataState?: DataState;
    /** One of Lando's own, or a code the contract declares. */
    readonly reason: string;
    /** Named once the data may have changed. */
    readonly restorePoint?: string | undefined;
    readonly cause?: unknown;
  },
) => {
  const { service, label, from, to } = upgrade;
  const { problem, remediation, dataState = "unchanged", reason, restorePoint, cause } = failure;
  const next =
    dataState === "unchanged"
      ? remediation
      : `Run \`lando start\` to finish. ${restorePoint === undefined ? "" : `Restore point ${restorePoint} has the ${label} ${from} data. `}If it fails again: ${remediation}`;
  return new ServiceDataMigrationError({
    app,
    service,
    dataVersion: { label, from, to },
    dataState,
    message: `Lando could not move ${service} from ${label} ${from} to ${to}: ${problem} ${dataSentence(dataState, upgrade)}`,
    remediation: next,
    reason,
    ...(dataState === "unchanged" || restorePoint === undefined ? {} : { restorePoint }),
    ...(cause === undefined ? {} : { cause }),
  });
};
