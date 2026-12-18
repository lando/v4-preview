import type { SourceGcReport } from "@lando/engine/operations/source-cache-gc";
import { type UiKvItem, type UiListItem, uiVerdict } from "@lando/sdk/ui";
import { ByteSize } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

const sourceBytes = (bytes: number): string => ByteSize.format(ByteSize.bytes(bytes));

const incompleteNote = (report: SourceGcReport): string => {
  if (report.reachability === "complete") return "";
  const bad = report.roots.filter((root) => root.status === "unreadable" || root.status === "corrupt");
  if (bad.length === 0) return " Reachability is incomplete.";
  const names = bad.map((root) => root.lockfile).join(", ");
  return ` Reachability is incomplete (unreadable/corrupt lockfiles: ${names}).`;
};

export const renderSourceGcReport = (report: SourceGcReport, ctx?: RenderContext): string => {
  const { totals } = report;
  const incomplete = incompleteNote(report).trim();
  const uiNotes: UiListItem[] = incomplete.length === 0 ? [] : [{ text: incomplete, tone: "warn" as const }];
  const empty = totals.entries === 0 && totals.eligible === 0;
  const kv: UiKvItem[] = empty
    ? []
    : report.prune
      ? [
          {
            label: "Removed",
            value: `${totals.removed} entr${totals.removed === 1 ? "y" : "ies"} (${sourceBytes(totals.removedBytes)})`,
          },
        ]
      : [
          {
            label: "Entries",
            value: `${totals.entries} (${sourceBytes(totals.bytes)})`,
          },
          {
            label: "Eligible",
            value: `${totals.eligible} (${sourceBytes(totals.eligibleBytes)})`,
            ...(totals.eligible > 0 ? { tone: "warn" as const } : { muted: true }),
          },
        ];
  return renderUiResult(
    uiVerdict({
      title: empty ? "No source-cache entries" : report.prune ? "Source cache pruned" : "Source cache report",
      tone: incomplete.length > 0 ? "warn" : empty ? "info" : "ok",
      ...(kv.length === 0 ? {} : { kv }),
      ...(uiNotes.length === 0 ? {} : { notes: uiNotes }),
      ...(!report.prune && totals.eligible > 0 ? { nextSteps: ["lando sources:gc --prune"] } : {}),
    }),
    ctx,
    () => {
      const notes = incompleteNote(report);
      if (empty) {
        return `No source-cache entries found.${notes}`;
      }
      if (report.prune) {
        return `Removed ${totals.removed} source-cache entr${totals.removed === 1 ? "y" : "ies"} (${sourceBytes(totals.removedBytes)}).${notes}`;
      }
      const base = `${totals.entries} source-cache entr${totals.entries === 1 ? "y" : "ies"} (${sourceBytes(totals.bytes)}); ${totals.eligible} eligible (${sourceBytes(totals.eligibleBytes)}).`;
      const hint = totals.eligible > 0 ? " Run lando sources:gc --prune to remove eligible entries." : "";
      return `${base}${hint}${notes}`;
    },
  );
};
