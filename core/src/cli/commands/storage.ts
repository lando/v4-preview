import type { previewAppStorageReset } from "@lando/engine/operations/storage-reset-app";
import { displayWidth, padEndToWidth } from "@lando/renderer/console-layout";
import type { StorageListResult, StorageResetAppResult } from "@lando/sdk/app";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import { uiDocument, uiList, uiRows, uiSection, uiTable } from "@lando/sdk/ui";
import type { Effect } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { countFooter } from "./panel-counts";
import { buildStartSummary, renderStartAppResult } from "./start-result";

type ResetStore = StorageResetAppResult["storage"]["reset"][number];
type KeptStore = StorageResetAppResult["storage"]["kept"][number];
type StorageResetPreview = Pick<
  Effect.Success<ReturnType<typeof previewAppStorageReset>>,
  "app" | "reset" | "holders" | "startScope"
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

/** One redacted, terminal-safe disclosure shared by the terminal prompt, MCP elicitation, and refusal. */
export const storageResetQuestion = (preview: StorageResetPreview, redactor: Redactor) => {
  const disclosed = (line: string) => escapeDiagnosticText(redactor.redactString(line));
  const names = new Intl.ListFormat("en");
  const count = preview.reset.length;
  const message = [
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
    .map(disclosed)
    .join("\n");
  return {
    message,
    steps: [
      ...(preview.holders.length === 0
        ? []
        : [`Remove the containers of ${names.format(preview.holders)} that use the volumes.`]),
      ...preview.reset.map(({ store }) => `Delete volume ${store.name}.`),
      `Start ${names.format(preview.startScope.services)} on fresh storage.`,
    ].map(disclosed),
    alternative: "or review the volumes with `lando storage:list` first",
  };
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
  const rows = [
    ...reset.map((store) => ({
      ...storageRow(store, resetOutcome(store)),
      tone: (store.fresh === "created" ? "ok" : "warn") as "ok" | "warn",
    })),
    ...kept.map((store) => ({
      ...storageRow(store, `kept (${store.disposition === "protected" ? store.reason : "not targeted"})`),
      tone: "skipped" as const,
    })),
  ];
  const notes = reset.some((store) => store.previous === "removed")
    ? ["Lando did not snapshot the deleted volumes."]
    : [];
  const summary = buildStartSummary(result);
  const storage = uiSection("Storage", [
    uiRows(rows),
    ...(notes.length === 0 ? [] : [uiList(notes, { style: "bullet" })]),
  ]);
  return renderUiResult(
    { ...summary, sections: [...(summary.sections ?? []), storage] },
    ctx,
    () =>
      [
        renderStartAppResult(result, ctx),
        "Storage:",
        ...rows.map(({ label, value, detail }) => `  ${label} — ${value} (${detail})`),
        ...notes,
      ].join("\n"),
    { leadingNewline: true },
  );
};

type HeldBy = Extract<
  Extract<StorageListResult["unused"], { readonly observed: true }>["volumes"][number]["usage"],
  { readonly kind: "held" }
>["heldBy"];

/** Native IDs are shortened the way container runtimes print them; JSON keeps the full ID. */
export const leftoverContainers = (
  containers: readonly { readonly service: string; readonly container: string }[],
): string =>
  containers
    .map(
      ({ service, container }) =>
        `the leftover container of removed service ${service} (${container.slice(0, 12)})`,
    )
    .join(", ");

/** How to free a volume held by containers, then prune it (`rerun` when prune already ran). */
export const heldAdvice = (heldBy: HeldBy, prune: "run" | "rerun"): string => {
  switch (heldBy) {
    case "app":
      return `run \`lando start\` to reconcile this app's containers, then ${prune} \`lando storage:prune\``;
    case "other":
      return `remove containers Lando doesn't manage for this app with your container runtime, then ${prune} \`lando storage:prune\``;
    default:
      return heldBy satisfies never;
  }
};

type ListedMount = StorageListResult["stores"][number]["mounts"][number];

const resetCell = (serviceReset: ListedMount["serviceReset"], pathReset: boolean): string => {
  switch (serviceReset) {
    case "replaced":
      return "replaced";
    case "shared":
      return pathReset
        ? "kept (shared; name every service or use --path)"
        : "kept (shared; name every service)";
    case "home":
    case "cache":
    case "global":
    case "subpath":
      return `kept (${serviceReset}${pathReset ? "; --path replaces it" : ""})`;
    default:
      return serviceReset satisfies never;
  }
};

export const renderStorageListResult = (
  { stores, unused }: StorageListResult,
  _input?: unknown,
  ctx?: RenderContext,
): string => {
  const header = ["SERVICE", "PATH", "CONTENTS", "RESET", "VOLUME"];
  const rows = stores.flatMap((store) => {
    const contents = storageLabel(store);
    const volume = `${store.store} (${store.presence})`;
    return store.mounts.length === 0
      ? [["-", "-", contents, "kept (unmounted)", volume]]
      : store.mounts.map(({ service, target, serviceReset, pathReset }) => [
          service,
          target,
          contents,
          resetCell(serviceReset, pathReset),
          volume,
        ]);
  });
  const inventory = !unused.observed
    ? [unused.reason]
    : unused.volumes.length === 0
      ? ["None."]
      : unused.volumes.map(({ store, usage }) => {
          switch (usage.kind) {
            case "removed-service":
              return `${store} (held only by ${leftoverContainers(usage.containers)}; \`lando storage:prune\` removes both)`;
            case "held":
              return `${store} (mounted by ${usage.holders.join(", ")}; ${heldAdvice(usage.heldBy, "run")})`;
            case "helpers":
              return `${store} (held only by Lando data helpers ${usage.holders.join(", ")})`;
            case "unheld":
              return `${store} (no holders observed)`;
            case "unproven":
              return `${store} (native volume identity not verified)`;
            default:
              return usage satisfies never;
          }
        });
  return renderUiResult(
    uiDocument({
      title: "Storage",
      blocks: [
        uiTable(
          header,
          rows.map((row) => row.map(escapeDiagnosticText)),
          { empty: "No managed storage volumes." },
        ),
      ],
      sections: [
        uiSection("Unused volumes", [
          uiList(
            inventory.map((line) => escapeDiagnosticText(line)),
            { style: "bullet" },
          ),
        ]),
      ],
      ...countFooter(stores.length, "store"),
    }),
    ctx,
    () => {
      const cells = [header, ...rows].map((row) => row.map(escapeDiagnosticText));
      const widths = header.map((_, i) => Math.max(...cells.map((row) => displayWidth(row[i] ?? ""))));
      const table = cells.map((row) =>
        row.map((cell, i) => (i === row.length - 1 ? cell : padEndToWidth(cell, widths[i] ?? 0))).join("  "),
      );
      return [
        ...table,
        "",
        "Unused volumes:",
        ...inventory.map((line) => `  ${escapeDiagnosticText(line)}`),
      ].join("\n");
    },
  );
};
