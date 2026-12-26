/** `lando remote`, `pull`, and `push` result rendering. */
import type {
  AppRemoteEntry,
  AppRemoteMutationResult,
  RemoteEnvironment as RemoteEnvironmentType,
  RemoteTestResult,
  SyncResult as SyncResultType,
} from "@lando/sdk/schema";
import { type UiKvItem, uiDocument, uiTable, uiVerdict } from "@lando/sdk/ui";

import { type RenderContext, renderUiResult } from "../renderer-boundary";

export const renderRemoteListResult = (
  result: ReadonlyArray<AppRemoteEntry>,
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiDocument({
      title: "Remotes",
      tone: "info",
      blocks: [
        uiTable(
          ["Remote", "Source"],
          result.map((entry) => [entry.name, entry.config.source]),
          { empty: "No remotes configured." },
        ),
      ],
      ...(result.length === 0 ? {} : { footer: `${result.length} configured` }),
    }),
    ctx,
    () => {
      if (result.length === 0) return "No remotes configured.";
      return result.map((entry) => `${entry.name}\t${entry.config.source}`).join("\n");
    },
  );

export const renderRemoteMutationResult = (
  result: AppRemoteMutationResult,
  action: "added" | "removed",
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiVerdict({
      title: action === "added" ? "Remote added" : "Remote removed",
      tone: "ok",
      variant: "compact",
      subtitle: result.remote,
    }),
    ctx,
    () => `${action}: ${result.remote}`,
  );

export const renderRemoteTestResult = (
  result: RemoteTestResult,
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string => {
  const kv: UiKvItem[] = [
    ...(result.env === undefined ? [] : [{ label: "Environment", value: result.env }]),
    ...(result.message === undefined ? [] : [{ label: "Detail", value: result.message }]),
  ];
  return renderUiResult(
    uiVerdict({
      title: result.ok ? "Remote check passed" : "Remote check failed",
      tone: result.ok ? "ok" : "error",
      variant: "compact",
      ...(kv.length === 0 ? {} : { kv }),
    }),
    ctx,
    () =>
      `${result.ok ? "ok" : "failed"}${result.env === undefined ? "" : `: ${result.env}`}${result.message === undefined ? "" : ` - ${result.message}`}`,
  );
};

export const renderRemoteEnvListResult = (
  result: ReadonlyArray<RemoteEnvironmentType>,
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiDocument({
      title: "Remote environments",
      tone: "info",
      blocks: [
        uiTable(
          ["Environment", "Role"],
          result.map((entry) => [
            entry.id,
            entry.default === true ? { text: "default", tone: "ok" } : { text: "—", muted: true },
          ]),
          { empty: "No remote environments." },
        ),
      ],
      ...(result.length === 0 ? {} : { footer: `${result.length} available` }),
    }),
    ctx,
    () => {
      if (result.length === 0) return "No remote environments.";
      return result.map((entry) => `${entry.id}${entry.default === true ? "\t(default)" : ""}`).join("\n");
    },
  );

export const renderSyncResult = (
  result: SyncResultType,
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiVerdict({
      title: `${result.direction === "pull" ? "Pulled" : "Pushed"} ${result.remote}@${result.env}`,
      tone: "ok",
      subtitle: result.changed ? "changed" : "unchanged",
      kv: [{ label: "Datasets", value: result.datasets.join(", ") }],
    }),
    ctx,
    () =>
      `${result.direction}: ${result.remote}@${result.env} (${result.datasets.join(", ")})${result.changed ? " changed" : " unchanged"}`,
  );
