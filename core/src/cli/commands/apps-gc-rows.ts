import { type AppsGcReport, isRecoveryOnlyRoot } from "@lando/engine/operations/apps-gc";
import { uiRows, uiSection } from "@lando/sdk/ui";

export const counted = (count: number, noun: string): string | undefined =>
  count === 0 ? undefined : `${count} ${noun}${count === 1 ? "" : "s"}`;

export const formatStorageBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
};

export const countedRuntimeStorage = (row: AppsGcReport["runtimeStorage"][number]): ReadonlyArray<string> =>
  [
    counted(row.items.filter((item) => item.kind === "anonymous-volume").length, "dangling anonymous volume"),
    counted(row.items.filter((item) => item.kind === "untagged-image").length, "untagged image"),
  ].filter((part) => part !== undefined);

const runtimeStorageHoldings = (row: AppsGcReport["runtimeStorage"][number]): string => {
  const parts = countedRuntimeStorage(row);
  const size =
    row.totalBytes === undefined
      ? row.sizesPartial === true
        ? ", size unknown"
        : ""
      : `, ${row.sizesPartial === true ? "at least " : ""}${formatStorageBytes(row.totalBytes)}`;
  return `${parts.join(", ") || "no reclaimable items"}${size}`;
};

const reportableRuntimeStorage = (row: AppsGcReport["runtimeStorage"][number]): boolean =>
  row.items.length > 0 || row.reportOnlyVolumes.length > 0 || row.message !== undefined;

const runtimeStorageDetail = (row: AppsGcReport["runtimeStorage"][number]): string | undefined => {
  const parts = row.items.map((item) => `${item.kind} ${item.name}`);
  if (row.reportOnlyVolumes.length > 0) {
    parts.push(`reported only and kept: ${row.reportOnlyVolumes.join(", ")}`);
  }
  if (row.message !== undefined) parts.unshift(row.message);
  return parts.length === 0 ? undefined : parts.join("; ");
};

export const runtimeOutcomeIncomplete = (row: AppsGcReport["runtimeStorageOutcomes"][number]): boolean =>
  row.reason !== undefined ||
  row.outcomes.some(
    (outcome) =>
      outcome.outcome === "changed" || outcome.outcome === "in-use" || outcome.outcome === "failed",
  );

const runtimeOutcomeDetail = (row: AppsGcReport["runtimeStorageOutcomes"][number]): string =>
  [
    ...(row.reason === undefined ? [] : [row.reason]),
    ...row.outcomes.map(
      (outcome) =>
        `${outcome.kind} ${outcome.id}: ${outcome.outcome}${outcome.reason === undefined ? "" : ` (${outcome.reason})`}`,
    ),
  ].join("; ") || "Nothing was removed.";

export const recoveryHoldings = (
  recovery: NonNullable<AppsGcReport["candidates"][number]["recovery"]>,
): string =>
  [
    ...recovery.checkpoints.map((id) => `checkpoint ${id}`),
    ...recovery.pendingRemovals.map((id) => `pending checkpoint removal ${id}`),
    ...recovery.snapshots.map(
      ({ id, store, provider, sizeBytes }) =>
        `snapshot ${id} (${store}, ${provider ?? "archive"}, ${formatStorageBytes(sizeBytes)})`,
    ),
  ].join(", ");

export const holdings = (root: AppsGcReport["candidates"][number]): string =>
  [
    counted(root.services.length, "container"),
    counted(root.dataVolumes.length, "data volume"),
    counted(root.cacheVolumes.length, "cache volume"),
    counted(root.journals.length, "unfinished start"),
    counted(root.ownershipMembers.length, "ownership record"),
    root.workerState ? "worker state" : undefined,
    root.appCaches ? "app caches" : undefined,
    root.dataIdentity ? "data-identity record" : undefined,
    root.recovery === undefined ? undefined : recoveryHoldings(root.recovery),
  ]
    .filter((part) => part !== undefined)
    .join(", ") || "recorded state only";

export const orphanHoldings = (row: AppsGcReport["orphanedDataRoots"][number]): string =>
  `containers: ${row.containers.map((container) => container.name).join(", ") || "none"}; networks: ${row.networks.map((network) => network.name).join(", ") || "none"}`;

export const gcScanLine = (
  scan: AppsGcReport["orphanScans"][number] | AppsGcReport["runtimeStorageScans"][number],
): string =>
  `${scan.provider}: ${scan.status}${scan.reason === undefined ? "" : ` (${scan.reason})`}${scan.endpoint === undefined ? "" : ` ${scan.endpoint}`}${scan.errorTag === undefined ? "" : ` ${scan.errorTag}`}${scan.message === undefined ? "" : `: ${scan.message}`}`;

export const skippedOrFailedOrphanScans = (report: AppsGcReport) =>
  report.orphanScans.filter((scan) => scan.status !== "scanned");

export const outcomeTone = (outcome: string) =>
  outcome === "failed" ? ("error" as const) : outcome === "retained" ? ("warn" as const) : ("ok" as const);

export const orphanOutcomeDetail = (orphan: AppsGcReport["orphans"][number]): string =>
  orphan.resources.length === 0
    ? orphan.reason
    : `${orphan.reason} (${orphan.resources.map((resource) => `${resource.kind} ${resource.name}: ${resource.outcome}${resource.reason === undefined ? "" : ` ${resource.reason}`}`).join("; ")})`;

export const runtimeStorageSections = (report: AppsGcReport) => {
  const scans = report.runtimeStorageScans.filter((scan) => scan.status !== "scanned");
  return [
    ...(report.runtimeStorage.length === 0
      ? []
      : [
          uiSection("Private runtime storage", [
            uiRows(
              report.runtimeStorage.filter(reportableRuntimeStorage).map((row) => {
                const detail = runtimeStorageDetail(row);
                return {
                  label: `${row.provider} (${row.engine.endpoint})`,
                  tone: "warn" as const,
                  value: runtimeStorageHoldings(row),
                  ...(detail === undefined ? {} : { detail }),
                  ...(row.approveCommand === undefined ? {} : { remedy: row.approveCommand }),
                };
              }),
              { empty: "No reclaimable private runtime storage." },
            ),
          ]),
        ]),
    ...(report.runtimeStorageOutcomes.length === 0
      ? []
      : [
          uiSection("Private runtime storage results", [
            uiRows(
              report.runtimeStorageOutcomes.map((row) => {
                const removed = row.outcomes.filter((outcome) => outcome.outcome === "removed").length;
                const kept = row.outcomes.length - removed;
                return {
                  label: `${row.provider} (${row.approval})`,
                  tone: runtimeOutcomeIncomplete(row) ? ("warn" as const) : ("ok" as const),
                  value:
                    row.outcomes.length === 0
                      ? "not removed"
                      : kept === 0
                        ? `${removed} removed`
                        : `${removed} removed, ${kept} kept`,
                  detail: runtimeOutcomeDetail(row),
                };
              }),
            ),
          ]),
        ]),
    ...(scans.length === 0
      ? []
      : [
          uiSection("Runtime storage scans", [
            uiRows(
              scans.map((scan) => ({
                label: scan.provider,
                tone: scan.status === "failed" ? ("error" as const) : ("warn" as const),
                value: scan.reason ?? scan.status,
                ...(scan.message !== undefined || scan.endpoint !== undefined
                  ? { detail: scan.message ?? scan.endpoint }
                  : {}),
              })),
            ),
          ]),
        ]),
  ];
};

export const appsGcNextSteps = (report: AppsGcReport): readonly string[] | undefined => {
  if (report.prune || report.candidates.length === 0) {
    const approvals = [
      ...report.orphanedDataRoots.map((row) => row.approveCommand),
      ...report.runtimeStorage.flatMap((row) =>
        row.approveCommand === undefined ? [] : [row.approveCommand],
      ),
    ];
    if (approvals.length === 0) return undefined;
    return report.prune ? ["lando apps:gc --prune --approve <token>"] : approvals;
  }
  if (report.candidates.every(isRecoveryOnlyRoot)) return undefined;
  return report.candidates.some((root) => !root.fileSyncCopiesRemovable)
    ? ["lando apps:gc --prune"]
    : ["lando apps:gc --prune", "lando apps:gc --prune --volumes"];
};

export const runtimeStoragePlainLines = (report: AppsGcReport): readonly string[] => {
  const scans = report.runtimeStorageScans.filter((scan) => scan.status !== "scanned");
  return [
    ...report.runtimeStorage.filter(reportableRuntimeStorage).map((row) => {
      const detail = runtimeStorageDetail(row);
      return `Private runtime storage ${row.provider} (${row.engine.endpoint}): ${runtimeStorageHoldings(row)}${detail === undefined ? "" : `. ${detail}`}.${row.approveCommand === undefined ? "" : ` ${row.approveCommand}`}`;
    }),
    ...report.runtimeStorageOutcomes.map(
      (row) =>
        `Private runtime storage ${row.provider} (${row.approval}): ${row.outcomes.length === 0 ? "not removed" : `${row.outcomes.filter((outcome) => outcome.outcome === "removed").length} removed`}: ${runtimeOutcomeDetail(row)}`,
    ),
    ...(scans.length === 0 ? [] : [`Runtime storage scans: ${scans.map(gcScanLine).join("; ")}`]),
  ];
};
