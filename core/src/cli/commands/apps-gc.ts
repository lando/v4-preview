import type { AppsGcReport } from "@lando/engine/operations/apps-gc";
import { type UiDocument, uiDocument, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { builtImageCleanupLines } from "./service-summary";

const counted = (count: number, noun: string): string | undefined =>
  count === 0 ? undefined : `${count} ${noun}${count === 1 ? "" : "s"}`;

const holdings = (root: AppsGcReport["candidates"][number]): string =>
  [
    counted(root.services.length, "container"),
    counted(root.dataVolumes.length, "data volume"),
    counted(root.cacheVolumes.length, "cache volume"),
    counted(root.journals.length, "unfinished start"),
  ]
    .filter((part) => part !== undefined)
    .join(", ") || "recorded state only";

const orphanHoldings = (row: AppsGcReport["orphanedDataRoots"][number]): string =>
  `containers: ${row.containers.map((container) => container.name).join(", ") || "none"}; networks: ${row.networks.map((network) => network.name).join(", ") || "none"}`;

const orphanScanLine = (scan: AppsGcReport["orphanScans"][number]): string =>
  `${scan.provider}: ${scan.status}${scan.reason === undefined ? "" : ` (${scan.reason})`}${scan.endpoint === undefined ? "" : ` ${scan.endpoint}`}${scan.errorTag === undefined ? "" : ` ${scan.errorTag}`}${scan.message === undefined ? "" : `: ${scan.message}`}`;

const skippedOrFailedOrphanScans = (report: AppsGcReport) =>
  report.orphanScans.filter((scan) => scan.status !== "scanned");

const orphanOutcomeDetail = (orphan: AppsGcReport["orphans"][number]): string =>
  orphan.resources.length === 0
    ? orphan.reason
    : `${orphan.reason} (${orphan.resources.map((resource) => `${resource.kind} ${resource.name}: ${resource.outcome}${resource.reason === undefined ? "" : ` ${resource.reason}`}`).join("; ")})`;

export const buildAppsGcDocument = (report: AppsGcReport): UiDocument => {
  const incomplete = report.scans.filter(
    (scan) => !scan.complete && (scan.recordedState || scan.errorTag !== undefined),
  );
  const explained = incomplete.filter(
    (scan) =>
      scan.errorTag !== undefined ||
      report.candidates.some((root) => root.providers.includes(scan.providerId)),
  );
  const unobserved = incomplete.filter((scan) => !explained.includes(scan)).map((scan) => scan.providerId);
  const imageNotes = builtImageCleanupLines(report.builtImages);
  const fileSyncWarnings = report.candidates
    .filter((root) => !root.fileSyncCopiesRemovable)
    .map((root) => ({
      label: root.root,
      tone: "warn" as const,
      value: "file-sync copies kept",
      detail: "Lando cannot remove this provider's file-sync copies of a deleted app yet.",
      remedy: "Rerun without `--volumes` to remove everything else.",
    }));
  const sections = [
    ...(report.prune
      ? [
          uiSection("results", [
            uiRows(
              [
                ...report.roots.map((root) => ({
                  label: root.root,
                  tone:
                    root.outcome === "failed"
                      ? ("error" as const)
                      : root.outcome === "retained"
                        ? ("warn" as const)
                        : ("ok" as const),
                  value: root.outcome,
                  detail: root.reason,
                  ...(root.error === undefined ? {} : { remedy: root.error.remediation }),
                })),
                ...report.orphans.map((orphan) => ({
                  label: `${orphan.dataRoot} (${orphan.provider})`,
                  tone:
                    orphan.outcome === "failed"
                      ? ("error" as const)
                      : orphan.outcome === "retained"
                        ? ("warn" as const)
                        : ("ok" as const),
                  value: orphan.outcome,
                  detail: orphanOutcomeDetail(orphan),
                })),
              ],
              { empty: "No missing app roots to prune." },
            ),
          ]),
        ]
      : [
          uiSection("candidates", [
            uiRows(
              report.candidates.map((root) => ({
                label: root.root,
                tone: "warn" as const,
                value: root.providers.join(", "),
                detail: holdings(root),
              })),
              { empty: "No missing app roots." },
            ),
          ]),
        ]),
    ...(report.orphanedDataRoots.length === 0
      ? []
      : [
          uiSection("Orphaned data roots", [
            uiRows(
              report.orphanedDataRoots.map((row) => ({
                label: row.dataRoot,
                tone: "warn" as const,
                value: `${row.provider} ${row.engine.endpoint}`,
                detail: orphanHoldings(row),
                remedy: row.approveCommand,
              })),
            ),
          ]),
        ]),
    ...(skippedOrFailedOrphanScans(report).length === 0
      ? []
      : [
          uiSection("orphan scans", [
            uiRows(
              skippedOrFailedOrphanScans(report).map((scan) => ({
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
    ...(report.unreadableJournals.length === 0
      ? []
      : [
          uiSection("unreadable journals", [
            uiRows(
              report.unreadableJournals.map((journal) => ({
                label: journal.path,
                tone: "error" as const,
                value: journal._tag,
                detail: journal.message,
                remedy: journal.remediation,
              })),
            ),
          ]),
        ]),
    ...(explained.length === 0 && unobserved.length === 0
      ? []
      : [
          uiSection("provider scans", [
            ...(explained.length === 0
              ? []
              : [
                  uiRows(
                    explained.map((scan) => ({
                      label: scan.providerId,
                      tone: "warn" as const,
                      detail: scan.message,
                    })),
                  ),
                ]),
            ...(unobserved.length === 0
              ? []
              : [
                  uiList([
                    `Not observed (their containers and volumes are not listed): ${unobserved.join(", ")}.`,
                  ]),
                ]),
          ]),
        ]),
    ...(fileSyncWarnings.length === 0 ? [] : [uiSection("file-sync", [uiRows(fileSyncWarnings)])]),
    ...(imageNotes.length === 0
      ? []
      : [uiSection("built images", [uiList(imageNotes, { style: "bullet" })])]),
  ];
  const hasFailed =
    report.unreadableJournals.length > 0 ||
    report.roots.some((root) => root.confirmed && root.outcome === "failed") ||
    report.orphans.some((orphan) => orphan.outcome === "failed");
  const nextSteps = report.prune
    ? report.orphanedDataRoots.length === 0
      ? undefined
      : ["lando apps:gc --prune --approve <token>"]
    : report.candidates.length === 0 && report.orphanedDataRoots.length === 0
      ? undefined
      : report.candidates.some((root) => !root.fileSyncCopiesRemovable)
        ? ["lando apps:gc --prune"]
        : ["lando apps:gc --prune", "lando apps:gc --prune --volumes"];
  return uiDocument({
    title: report.prune ? "Apps garbage collection" : "Missing app roots",
    tone: hasFailed ? "error" : report.candidates.length > 0 ? "warn" : "ok",
    subtitle: `${report.candidates.length} missing app ${report.candidates.length === 1 ? "root" : "roots"}`,
    sections,
    ...(nextSteps === undefined ? {} : { nextSteps }),
    footer: report.prune
      ? `Removed ${report.completedJournalsRemoved} completed journal documents`
      : `${report.candidates.length} ${report.candidates.length === 1 ? "candidate" : "candidates"}`,
  });
};

export const renderPlainAppsGcReport = (report: AppsGcReport): string => {
  const incomplete = report.scans.filter(
    (scan) => !scan.complete && (scan.recordedState || scan.errorTag !== undefined),
  );
  const explained = incomplete.filter(
    (scan) =>
      scan.errorTag !== undefined ||
      report.candidates.some((root) => root.providers.includes(scan.providerId)),
  );
  const unobserved = incomplete.filter((scan) => !explained.includes(scan)).map((scan) => scan.providerId);
  const orphanScans = skippedOrFailedOrphanScans(report);
  return [
    `${report.candidates.length} missing app root${report.candidates.length === 1 ? "" : "s"}.`,
    ...report.unreadableJournals.map(
      (journal) =>
        `Unreadable journal ${journal.path}: ${journal._tag}: ${journal.message} ${journal.remediation}`,
    ),
    ...explained.map((scan) => `${scan.providerId}: ${scan.message}`),
    ...(unobserved.length === 0
      ? []
      : [`Not observed (their containers and volumes are not listed): ${unobserved.join(", ")}.`]),
    ...(report.prune
      ? [
          ...report.roots.map(
            (root) =>
              `${root.outcome}: ${root.root}: ${root.reason}${root.error === undefined ? "" : ` ${root.error.remediation}`}`,
          ),
          ...report.orphans.flatMap((orphan) => [
            `${orphan.outcome}: ${orphan.dataRoot} (${orphan.provider}): ${orphanOutcomeDetail(orphan)}`,
            ...orphan.resources.map(
              (resource) =>
                `  ${resource.kind} ${resource.name}: ${resource.outcome}${resource.reason === undefined ? "" : `: ${resource.reason}`}`,
            ),
          ]),
        ]
      : report.candidates.map((root) => `${root.root} (${root.providers.join(", ")}: ${holdings(root)})`)),
    ...(report.orphanedDataRoots.length === 0
      ? []
      : [
          "Orphaned data roots:",
          ...report.orphanedDataRoots.map(
            (row) =>
              `${row.dataRoot} (${row.provider} ${row.engine.endpoint}): ${orphanHoldings(row)}; ${row.approveCommand}`,
          ),
        ]),
    ...(orphanScans.length === 0
      ? []
      : [`Orphan scans: ${orphanScans.map(orphanScanLine).join("; ")}`]),
    ...report.candidates
      .filter((root) => !root.fileSyncCopiesRemovable)
      .map(
        (root) =>
          `${root.root}: file-sync copies kept. Lando cannot remove this provider's file-sync copies of a deleted app yet; rerun without --volumes to remove everything else.`,
      ),
    ...(report.prune
      ? [
          `Removed ${report.completedJournalsRemoved} completed journal documents.`,
          ...(report.orphanedDataRoots.length === 0
            ? []
            : ["Run lando apps:gc --prune --approve <token> to remove an orphaned data root."]),
        ]
      : [
          report.candidates.some((root) => !root.fileSyncCopiesRemovable)
            ? "Run lando apps:gc --prune to clean up while keeping data and file-sync copies of app files."
            : "Run lando apps:gc --prune to clean up; add --volumes to delete data and file-sync copies of app files.",
        ]),
    ...builtImageCleanupLines(report.builtImages),
  ].join("\n");
};

export const renderAppsGcReport = (report: AppsGcReport, _input?: unknown, ctx?: RenderContext): string =>
  renderUiResult(buildAppsGcDocument(report), ctx, () => renderPlainAppsGcReport(report));
