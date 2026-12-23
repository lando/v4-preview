import type { previewStoragePrune } from "@lando/engine/operations/storage-prune";
import type { StoragePruneResult } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import { type UiRow, uiDocument, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import { DateTime, type Effect } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { heldAdvice, leftoverContainers } from "./storage";

type Preview = Effect.Success<ReturnType<typeof previewStoragePrune>>;

/** The creation date as the user's calendar shows it; JSON keeps the UTC instant. */
const createdOn = (createdAt: DateTime.Utc | undefined, timeZone: DateTime.TimeZone): string =>
  createdAt === undefined
    ? "creation date unknown"
    : `created ${DateTime.formatIsoDate(DateTime.setZone(createdAt, timeZone))}`;

/** One redacted, terminal-safe disclosure shared by the terminal prompt, MCP elicitation, and refusal. */
export const storagePruneQuestion = (
  preview: Pick<Preview, "app" | "volumes">,
  redactor: Redactor,
  timeZone: DateTime.TimeZone,
) => {
  const disclosed = (line: string) => escapeDiagnosticText(redactor.redactString(line));
  const removed = preview.volumes.filter(({ approval }) => approval !== undefined);
  const count = removed.length;
  const noun = count === 1 ? "volume" : "volumes";
  const leftoverById = new Map(
    removed.flatMap(({ usage }) =>
      usage.kind === "removed-service"
        ? usage.containers.map((leftover) => [leftover.container, leftover] as const)
        : [],
    ),
  );
  const containers = leftoverById.size;
  const leftovers =
    containers === 0
      ? ""
      : ` and remove ${containers} leftover ${containers === 1 ? "container" : "containers"} of removed services`;
  const message = [
    `Delete ${count} unused ${noun} of ${preview.app}${leftovers}? No service in the Landofile mounts ${count === 1 ? "it" : "them"}. Lando takes no snapshot.`,
    ...preview.volumes.map(({ store, createdAt, usage, approval }) => {
      if (approval !== undefined && usage.kind === "removed-service")
        return `  ${store} (${createdOn(createdAt, timeZone)}; held only by ${leftoverContainers(usage.containers)})`;
      if (approval !== undefined)
        return usage.kind === "helpers"
          ? `  ${store} (${createdOn(createdAt, timeZone)}; held only by Lando data helpers)`
          : `  ${store} (${createdOn(createdAt, timeZone)})`;
      const unproven = "Lando could not prove it created this volume";
      switch (usage.kind) {
        case "held":
          return `Kept: ${store} (mounted by container ${usage.holders.join(", ")}; ${heldAdvice(usage.heldBy, "rerun")})`;
        case "helpers":
          return `Kept: ${store} (held only by Lando data helpers ${usage.holders.join(", ")}; ${unproven})`;
        case "removed-service":
          return `Kept: ${store} (held only by ${leftoverContainers(usage.containers)}; ${unproven})`;
        case "unheld":
        case "unproven":
          return `Kept: ${store} (${unproven})`;
        default:
          return usage satisfies never;
      }
    }),
  ]
    .map(disclosed)
    .join("\n");
  return {
    message,
    complete: true,
    steps: [
      ...[...leftoverById.values()].map((leftover) => `Remove ${leftoverContainers([leftover])}.`),
      ...removed.map(({ store }) => `Delete volume ${store}.`),
    ].map(disclosed),
    alternative:
      "or list the volumes with `lando storage:list` and pass --approve with the tokens of the ones to delete",
  };
};

export const renderStoragePruneResult = (
  { containersRemoved, removed, skipped, unmatchedApprovals = [] }: StoragePruneResult,
  _input?: unknown,
  ctx?: RenderContext,
): string => {
  const rows: UiRow[] = [
    ...containersRemoved.map(({ service, container }) => ({
      label: `${service} (${container.slice(0, 12)})`,
      tone: "ok" as const,
      value: "container removed",
    })),
    ...removed.map(({ store }) => ({
      label: escapeDiagnosticText(store),
      tone: "ok" as const,
      value: "deleted",
    })),
    ...skipped.map((entry): UiRow => {
      const label = escapeDiagnosticText(entry.store);
      switch (entry.reason) {
        case "held":
          return {
            label,
            tone: "warn",
            value: "kept",
            detail: escapeDiagnosticText(
              entry.holders.length === 0 ? "in use" : `mounted by container ${entry.holders.join(", ")}`,
            ),
            ...(entry.heldBy === undefined ? {} : { remedy: heldAdvice(entry.heldBy, "rerun") }),
          };
        case "helpers":
          return {
            label,
            tone: "warn",
            value: "kept",
            detail: escapeDiagnosticText(`in use by Lando data helper ${entry.holders.join(", ")}`),
            remedy:
              "Wait for that data operation to finish and rerun, or run `lando doctor` if it keeps blocking.",
          };
        case "unproven":
          return { label, tone: "warn", value: "kept", detail: escapeDiagnosticText(entry.detail) };
        case "not-approved":
          return {
            label,
            tone: "skipped",
            value: "kept",
            detail: "changed or not approved; rerun to review it",
          };
        case "gone":
          return {
            label,
            tone: "skipped",
            value: "gone",
            detail: "already removed by something else",
          };
        default:
          return entry satisfies never;
      }
    }),
  ];
  const counts = [];
  if (removed.length) counts.push(`${removed.length} deleted`);
  if (skipped.length) counts.push(`${skipped.length} kept`);
  return renderUiResult(
    uiDocument({
      title: "Storage prune",
      tone: unmatchedApprovals.length > 0 ? "error" : skipped.length > 0 ? "warn" : "ok",
      blocks: [uiRows(rows, { empty: "No unused volumes to prune." })],
      ...(unmatchedApprovals.length === 0
        ? {}
        : {
            sections: [
              uiSection("Unmatched approvals", [
                uiList(
                  unmatchedApprovals.map((token) => ({
                    text: escapeDiagnosticText(`Approval ${token} matched no volume.`),
                    tone: "error" as const,
                    remedy: "Rerun `lando storage:list` to review current candidates.",
                  })),
                ),
              ]),
            ],
          }),
      ...(counts.length === 0 ? {} : { footer: counts.join(" · ") }),
    }),
    ctx,
    () => {
      const lines = [
        ...containersRemoved.map(
          ({ service, container }) =>
            `Removed: leftover container of removed service ${service} (${container.slice(0, 12)})`,
        ),
        ...removed.map(({ store }) => `Deleted: ${store}`),
        ...skipped.map((entry) => {
          switch (entry.reason) {
            case "held":
              return `Kept: ${entry.store} (${entry.holders.length === 0 ? "in use" : `mounted by container ${entry.holders.join(", ")}`}${entry.heldBy === undefined ? "" : `; ${heldAdvice(entry.heldBy, "rerun")}`})`;
            case "helpers":
              return `Kept: ${entry.store} (in use by Lando data helper ${entry.holders.join(", ")}; wait for that data operation to finish and rerun, or run \`lando doctor\` if it keeps blocking)`;
            case "unproven":
              return `Kept: ${entry.store} (${entry.detail})`;
            case "not-approved":
              return `Kept: ${entry.store} (changed or not approved; rerun to review it)`;
            case "gone":
              return `Gone: ${entry.store} (already removed by something else)`;
            default:
              return entry satisfies never;
          }
        }),
        ...unmatchedApprovals.map(
          (token) =>
            `Approval ${token} matched no volume; rerun \`lando storage:list\` to review current candidates.`,
        ),
      ];
      return lines.length === 0 ? "No unused volumes to prune." : lines.map(escapeDiagnosticText).join("\n");
    },
  );
};
