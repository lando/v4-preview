import type { SnapshotForgetResult } from "@lando/engine/operations/snapshot-forget";
import { quoteProjectText } from "@lando/sdk/renderer";
import type { SnapshotGcReport } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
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

export const renderSnapshotGcReport = (report: SnapshotGcReport, ctx?: RenderContext): string => {
  const unavailable = report.providers
    .filter((provider) => provider.status === "unavailable")
    .map((provider) => provider.provider);
  const failed = report.providers.filter((provider) => provider.status === "failed");
  const uiNotes = [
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
  const partial = report.prune && report.removedCount < report.totalCount;
  const emptyTitle = uiNotes.length > 0 ? "Snapshot image check incomplete" : "No orphaned snapshots";
  const title = partial
    ? "Snapshot image removal incomplete"
    : report.totalCount === 0
      ? emptyTitle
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
                value: partial
                  ? `${report.removedCount} of ${report.totalCount}`
                  : `${report.prune ? report.removedCount : report.totalCount} (${snapshotBytes(report.totalBytes)})`,
              },
            ],
          }
        : {}),
      ...(uiNotes.length === 0 ? {} : { notes: uiNotes }),
      ...(!report.prune && report.totalCount > 0 ? { nextSteps: ["lando snapshots:gc --prune"] } : {}),
    }),
    ctx,
    () => {
      const notes = uiNotes.map(({ text }) => ` ${text}`).join("");
      if (report.totalCount === 0) return notes ? `${emptyTitle}.${notes}` : "No orphaned snapshots found.";
      if (partial)
        return `Removed ${report.removedCount} of ${report.totalCount} orphaned snapshot images.${notes}`;
      if (report.prune)
        return `Removed ${report.removedCount} orphaned snapshots (${snapshotBytes(report.totalBytes)}).${notes}`;
      return `${report.totalCount} orphaned snapshots (${snapshotBytes(report.totalBytes)}). Run lando snapshots:gc --prune to remove them.${notes}`;
    },
  );
};

export const snapshotForgetDescription = (result: SnapshotForgetResult) => {
  const record = `snapshot record ${quoteProjectText(result.id)} in store ${quoteProjectText(result.store)} for ${quoteProjectText(result.app)} (owner ${result.ownerKey})`;
  const action = result.forgotten
    ? `Forgot ${record}.`
    : `Forgetting ${record} removes it from the restore list.`;
  return [
    action,
    `The managed image ${quoteProjectText(result.digest)} may remain. Lando does not check or delete it. Without this record's protection, snapshots:gc --prune may delete it.`,
  ];
};

export const renderSnapshotForget = (result: SnapshotForgetResult, ctx?: RenderContext) => {
  const lines = snapshotForgetDescription(result);
  return renderUiResult(
    uiVerdict({
      title: result.forgotten ? "Snapshot record forgotten" : "Preview only",
      tone: "warn",
      notes: lines,
    }),
    ctx,
    () => `${result.forgotten ? "" : "Preview only. No record changed. "}${lines.join(" ")}`,
  );
};
