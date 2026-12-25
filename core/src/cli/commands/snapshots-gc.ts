import type { SnapshotGcReport } from "@lando/sdk/services";
import { type UiListItem, uiVerdict } from "@lando/sdk/ui";
import { ByteSize } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

export const snapshotBytes = (bytes: number): string => ByteSize.format(ByteSize.bytes(bytes));

/** What snapshots:gc --prune asks before it deletes the orphans in this report. */
export const snapshotPruneQuestion = (report: SnapshotGcReport) => {
  const images = (count: number, bytes: number) =>
    `${count} orphaned snapshot image${count === 1 ? "" : "s"} (${snapshotBytes(bytes)})`;
  const holding = report.providers.filter(({ orphans }) => orphans.length > 0);
  const where = new Intl.ListFormat("en").format(holding.map(({ provider }) => provider));
  return {
    message: `Delete ${images(report.totalCount, report.totalBytes)} on ${where}? No saved snapshot uses ${
      report.totalCount === 1 ? "it" : "them"
    }, and this cannot be undone.`,
    steps: holding.map(
      ({ provider, orphans }) =>
        `Delete ${images(
          orphans.length,
          orphans.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0),
        )} on ${provider}.`,
    ),
    alternative: "or drop --prune to list them without deleting",
  };
};

const providerNotes = (report: SnapshotGcReport): string => {
  const named = (status: "unavailable" | "failed") =>
    report.providers.filter((provider) => provider.status === status).map((provider) => provider.provider);
  const unavailable = named("unavailable");
  const failed = report.providers.filter((provider) => provider.status === "failed");
  return [
    ...(unavailable.length === 0 ? [] : [` Skipped unavailable providers: ${unavailable.join(", ")}.`]),
    ...failed.map(
      (provider) => ` Could not check ${provider.provider}: ${provider.error ?? "unknown error"}.`,
    ),
  ].join("");
};

export const renderSnapshotGcReport = (report: SnapshotGcReport, ctx?: RenderContext): string => {
  const unavailable = report.providers
    .filter((provider) => provider.status === "unavailable")
    .map((provider) => provider.provider);
  const failed = report.providers.filter((provider) => provider.status === "failed");
  const uiNotes: UiListItem[] = [
    ...(unavailable.length === 0
      ? []
      : [{ text: `Skipped unavailable providers: ${unavailable.join(", ")}.`, tone: "warn" as const }]),
    ...failed.map((provider) => ({
      text: `Could not check ${provider.provider}: ${provider.error ?? "unknown error"}.`,
      tone: "error" as const,
    })),
  ];
  const tone =
    failed.length > 0 ? "error" : unavailable.length > 0 ? "warn" : report.totalCount === 0 ? "info" : "ok";
  const title =
    report.totalCount === 0
      ? "No orphaned snapshots"
      : report.prune
        ? "Orphaned snapshots removed"
        : "Orphaned snapshots found";
  return renderUiResult(
    uiVerdict({
      title,
      tone,
      ...(report.totalCount > 0
        ? {
            kv: [
              {
                label: report.prune ? "Removed" : "Orphaned",
                value: `${report.prune ? report.removedCount : report.totalCount} (${snapshotBytes(report.totalBytes)})`,
              },
            ],
          }
        : {}),
      ...(uiNotes.length === 0 ? {} : { notes: uiNotes }),
      ...(!report.prune && report.totalCount > 0 ? { nextSteps: ["lando snapshots:gc --prune"] } : {}),
    }),
    ctx,
    () => {
      const notes = providerNotes(report);
      if (report.totalCount === 0) return `No orphaned snapshots found.${notes}`;
      if (report.prune)
        return `Removed ${report.removedCount} orphaned snapshots (${snapshotBytes(report.totalBytes)}).${notes}`;
      return `${report.totalCount} orphaned snapshots (${snapshotBytes(report.totalBytes)}). Run lando snapshots:gc --prune to remove them.${notes}`;
    },
  );
};
