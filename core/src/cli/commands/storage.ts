import type { previewAppStorageReset } from "@lando/engine/operations/storage-reset-app";
import { type SummarySection, formatQuietSummary } from "@lando/renderer/summary";
import type { StorageResetAppResult } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import type { Effect } from "effect";
import { type RenderContext, isDecoratedContext, summaryPaintOptions } from "../renderer-boundary";
import { buildStartSummary, renderStartAppResult } from "./start-result";

type ResetStore = StorageResetAppResult["storage"]["reset"][number];
type KeptStore = StorageResetAppResult["storage"]["kept"][number];
type StorageResetPreview = Omit<
  Effect.Success<ReturnType<typeof previewAppStorageReset>>,
  "target" | "volumes"
>;

export const storageLabel = (store: Pick<ResetStore, "role" | "databaseFamily">): string => {
  // Product names belong to plugin diagnostics; the shared storage result carries the family identifier.
  if (store.databaseFamily !== undefined) return `${store.databaseFamily} data`;
  switch (store.role) {
    case "data":
      return "data";
    case "dependency-environment":
      return "dependency environment";
    case "shadow":
      return "shadow volume";
    case "home":
      return "home directory";
    case "cache":
      return "shared cache";
    default:
      return store.role satisfies never;
  }
};

const mountLabel = ({ service, target }: ResetStore["mounts"][number]): string => `${service}: ${target}`;

const otherMounts = ([, ...rest]: ResetStore["mounts"]): string =>
  rest.length === 0 ? "" : `; also ${rest.map(mountLabel).join(", ")}`;

export const storageResetConfirmation = (preview: StorageResetPreview, redactor: Redactor): string => {
  const count = preview.reset.length;
  return [
    `Delete ${count} ${count === 1 ? "volume" : "volumes"} and start ${preview.app} on fresh storage?`,
    ...preview.reset.flatMap((entry) => [
      `  ${mountLabel(entry.mounts[0])} (${storageLabel(entry)}), volume ${entry.store.name}${otherMounts(entry.mounts)}`,
      ...entry.databases.map(
        (database) =>
          `  To keep ${database}'s data, run \`lando db:export <file> --service ${database}\` first.`,
      ),
    ]),
    `Services whose containers the reset may explicitly remove: ${preview.holders.join(", ")}.`,
    `Start scope: ${preview.startScope.services.join(", ")}.`,
    "Ordinary start may replace drifted containers. Removing containers can discard their anonymous volumes.",
    "Lando takes no snapshot. Other named volumes are kept.",
  ]
    .map((line) => escapeDiagnosticText(redactor.redactString(line)))
    .join("\n");
};

const resetOutcome = (store: ResetStore): string => {
  if (store.previous === "removed")
    return store.fresh === "created" ? "replaced" : "deleted, new volume not confirmed";
  return store.fresh === "created" ? "absent before, created" : "absent before, creation not confirmed";
};

const storageRow = (store: ResetStore | KeptStore, value: string) => ({
  label: escapeDiagnosticText(mountLabel(store.mounts[0])),
  value,
  detail: escapeDiagnosticText(`${storageLabel(store)}, volume ${store.store}${otherMounts(store.mounts)}`),
});

export const renderStorageResetResult = (result: StorageResetAppResult, ctx?: RenderContext): string => {
  const { reset, kept } = result.storage;
  const storage = {
    title: "Storage",
    rows: [
      ...reset.map((store) => storageRow(store, resetOutcome(store))),
      ...kept.map((store) =>
        storageRow(store, `kept (${store.disposition === "protected" ? store.reason : "not targeted"})`),
      ),
    ],
    notes: reset.some((store) => store.previous === "removed")
      ? ["Lando did not snapshot the deleted volumes."]
      : [],
  } satisfies SummarySection;
  if (isDecoratedContext(ctx)) {
    const summary = buildStartSummary(result);
    const document = { ...summary, sections: [...summary.sections, storage] };
    return `\n${formatQuietSummary(document, summaryPaintOptions(ctx))}`;
  }
  return [
    renderStartAppResult(result, ctx),
    `${storage.title}:`,
    ...storage.rows.map(({ label, value, detail }) => `  ${label} — ${value} (${detail})`),
    ...storage.notes,
  ].join("\n");
};
