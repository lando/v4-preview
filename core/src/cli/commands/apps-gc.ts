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
              report.roots.map((root) => ({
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
    report.roots.some((root) => root.confirmed && root.outcome === "failed");
  const nextSteps = report.prune
    ? undefined
    : report.candidates.length === 0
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
      ? report.roots.map(
          (root) =>
            `${root.outcome}: ${root.root}: ${root.reason}${root.error === undefined ? "" : ` ${root.error.remediation}`}`,
        )
      : report.candidates.map((root) => `${root.root} (${root.providers.join(", ")}: ${holdings(root)})`)),
    ...report.candidates
      .filter((root) => !root.fileSyncCopiesRemovable)
      .map(
        (root) =>
          `${root.root}: file-sync copies kept. Lando cannot remove this provider's file-sync copies of a deleted app yet; rerun without --volumes to remove everything else.`,
      ),
    ...(report.prune
      ? [`Removed ${report.completedJournalsRemoved} completed journal documents.`]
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
