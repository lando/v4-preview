import { type AppsGcReport, isRecoveryOnlyRoot } from "@lando/engine/operations/apps-gc";
import { type UiDocument, uiDocument, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import {
  appsGcNextSteps,
  gcScanLine,
  holdings,
  orphanHoldings,
  orphanOutcomeDetail,
  outcomeTone,
  runtimeOutcomeIncomplete,
  runtimeStoragePlainLines,
  runtimeStorageSections,
  skippedOrFailedOrphanScans,
} from "./apps-gc-rows";
import { builtImageCleanupLines } from "./service-summary";

const unmatchedApprovalMessage = "An approval no longer matches the inventory. Run lando apps:gc again.";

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
  const orphanScans = skippedOrFailedOrphanScans(report);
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
    ...(report.unmatchedApprovals.length === 0
      ? []
      : [uiSection("Unmatched approvals", [uiList([unmatchedApprovalMessage])])]),
    ...(report.prune
      ? [
          uiSection("Results", [
            uiRows(
              [
                ...report.roots.map((root) => ({
                  label: root.root,
                  tone: outcomeTone(root.outcome),
                  value: root.outcome,
                  detail: root.reason,
                  ...(root.error === undefined ? {} : { remedy: root.error.remediation }),
                })),
                ...report.orphans.map((orphan) => ({
                  label: `${orphan.dataRoot} (${orphan.provider})`,
                  tone: outcomeTone(orphan.outcome),
                  value: orphan.outcome,
                  detail: orphanOutcomeDetail(orphan),
                })),
              ],
              { empty: "No missing app roots to prune." },
            ),
          ]),
        ]
      : [
          uiSection("Candidates", [
            uiRows(
              report.candidates.map((root) => ({
                label: root.root,
                tone: "warn" as const,
                value:
                  root.providers.length > 0
                    ? root.providers.join(", ")
                    : isRecoveryOnlyRoot(root)
                      ? "backups only"
                      : "host records only",
                detail: holdings(root),
                ...(root.recovery === undefined
                  ? {}
                  : { remedy: `Delete only these backups: ${root.recovery.approveCommand}` }),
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
    ...runtimeStorageSections(report),
    ...(orphanScans.length === 0
      ? []
      : [
          uiSection("Orphan scans", [
            uiRows(
              orphanScans.map((scan) => ({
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
          uiSection("Unreadable journals", [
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
    ...(report.unreadableRecords.length === 0
      ? []
      : [
          uiSection("unreadable records", [
            uiRows(
              report.unreadableRecords.map((record) => ({
                label: record.path,
                tone: "error" as const,
                value: record.kind,
                detail: record.message,
                remedy: record.remediation,
              })),
            ),
          ]),
        ]),
    ...(report.unattributableRecords === 0
      ? []
      : [
          uiSection("unattributable records", [
            uiList([
              `${report.unattributableRecords} record(s) written before roots were recorded name no app folder, so they are kept. Starting the owning app once lets a later sweep attribute them.`,
            ]),
          ]),
        ]),
    ...(explained.length === 0 && unobserved.length === 0
      ? []
      : [
          uiSection("Provider scans", [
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
    ...(fileSyncWarnings.length === 0 ? [] : [uiSection("File sync", [uiRows(fileSyncWarnings)])]),
    ...(imageNotes.length === 0
      ? []
      : [uiSection("Built images", [uiList(imageNotes, { style: "bullet" })])]),
  ];
  const hasFailed =
    report.unmatchedApprovals.length > 0 ||
    report.unreadableJournals.length > 0 ||
    report.roots.some((root) => root.confirmed && root.outcome === "failed") ||
    report.orphans.some((orphan) => orphan.outcome === "failed") ||
    report.runtimeStorageOutcomes.some(runtimeOutcomeIncomplete);
  const nextSteps = appsGcNextSteps(report);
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
    ...(report.unmatchedApprovals.length === 0 ? [] : [unmatchedApprovalMessage]),
    ...report.unreadableJournals.map(
      (journal) =>
        `Unreadable journal ${journal.path}: ${journal._tag}: ${journal.message} ${journal.remediation}`,
    ),
    ...report.unreadableRecords.map(
      (record) => `Unreadable ${record.kind} record ${record.path}: ${record.message} ${record.remediation}`,
    ),
    ...(report.unattributableRecords === 0
      ? []
      : [
          `${report.unattributableRecords} record(s) written before roots were recorded name no app folder, so they are kept. Starting the owning app once lets a later sweep attribute them.`,
        ]),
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
      : report.candidates.map(
          (root) =>
            `${root.root}${root.providers.length === 0 ? "" : ` (${root.providers.join(", ")})`}: ${holdings(root)}${root.recovery === undefined ? "" : `\n  Delete only these backups: ${root.recovery.approveCommand}`}`,
        )),
    ...(report.orphanedDataRoots.length === 0
      ? []
      : [
          "Orphaned data roots:",
          ...report.orphanedDataRoots.map(
            (row) =>
              `${row.dataRoot} (${row.provider} ${row.engine.endpoint}): ${orphanHoldings(row)}; ${row.approveCommand}`,
          ),
        ]),
    ...(orphanScans.length === 0 ? [] : [`Orphan scans: ${orphanScans.map(gcScanLine).join("; ")}`]),
    ...runtimeStoragePlainLines(report),
    ...report.candidates
      .filter((root) => !root.fileSyncCopiesRemovable)
      .map(
        (root) =>
          `${root.root}: file-sync copies kept. Lando cannot remove this provider's file-sync copies of a deleted app yet; rerun without --volumes to remove everything else.`,
      ),
    ...(report.prune
      ? [
          `Removed ${report.completedJournalsRemoved} completed journal documents.`,
          ...(report.orphanedDataRoots.length === 0 &&
          report.runtimeStorage.every((row) => row.approveCommand === undefined)
            ? []
            : [
                "Run lando apps:gc --prune --approve <token> to remove an orphaned data root or approved private runtime storage.",
              ]),
        ]
      : report.candidates.every(isRecoveryOnlyRoot)
        ? []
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
