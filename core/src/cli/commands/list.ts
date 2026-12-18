import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
  APPS_LIST_STATUSES,
  type AppsListEntry,
  AppsListEntrySchema,
  type AppsListInventoryFailure,
  AppsListInventoryFailureSchema,
  type AppsListPruneFailure,
  AppsListPruneFailureSchema,
  AppsListResultSchema,
  type AppsListStatus,
  type ListServicesOptions,
  type ListServicesResult,
  appliedPlansDirectory,
  listApps,
  listAppsWithPrune,
} from "@lando/engine/operations/list-apps";
import { resolveScopedHostEnv } from "@lando/engine/services/host-execution-context";
import { hasC0OrDel } from "@lando/renderer/console-layout";
import type { AppLockTimeoutError, CacheError, LandoCommandError, StateStoreError } from "@lando/sdk/errors";
import {
  type ConfigService,
  type FileSystem,
  HostEnvironment,
  RuntimeCwd,
  type StateStore,
} from "@lando/sdk/services";
import { type UiDocument, type UiTone, uiDocument, uiList, uiRows, uiSection, uiTable } from "@lando/sdk/ui";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { CliInvocation, processInvocationDefaults } from "../../runtime/invocation-context";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

export type {
  AppsListEntry,
  AppsListInventoryFailure,
  AppsListPruneFailure,
  AppsListStatus,
  ListServicesOptions,
  ListServicesResult,
};
export {
  APPS_LIST_STATUSES,
  AppsListEntrySchema,
  AppsListInventoryFailureSchema,
  AppsListPruneFailureSchema,
  AppsListResultSchema,
  appliedPlansDirectory,
};

const appRootHref = (appRoot: string): string | undefined => {
  if (appRoot.length === 0 || !isAbsolute(appRoot) || hasC0OrDel(appRoot)) return undefined;
  return pathToFileURL(appRoot).href;
};

const appStatusTone = (status: AppsListStatus, stale?: boolean): UiTone => {
  if (stale === true) return "warn";
  switch (status) {
    case "active":
      return "ok";
    case "stopped":
      return "skipped";
    case "unknown":
      return "warn";
  }
};

export const buildAppsListDocument = (
  result: ListServicesResult,
  options?: { readonly filtered?: boolean },
): UiDocument => {
  const emptyText =
    options?.filtered === true ? "No Lando apps match the filters." : "No Lando apps applied on this host.";
  const sections = [
    ...(result.appliedStateIssues === undefined || result.appliedStateIssues.length === 0
      ? []
      : [
          uiSection("warnings", [
            uiRows(
              result.appliedStateIssues.map((issue) => ({
                label: issue.message,
                tone: "warn" as const,
                remedy: issue.remediation,
              })),
            ),
          ]),
        ]),
    ...(result.inventoryFailures === undefined || result.inventoryFailures.length === 0
      ? []
      : [
          uiSection("inventory errors", [
            uiRows(
              result.inventoryFailures.map((failure) => ({
                label: `${failure.providerId}${failure.path === undefined ? "" : ` (${failure.path})`}`,
                tone: "error" as const,
                detail: failure.message,
                remedy: failure.remediation,
              })),
            ),
          ]),
        ]),
    ...(result.pruned === undefined
      ? []
      : [
          uiSection("pruned", [
            uiList(
              result.pruned.map((entry) => `${entry.appId} (${entry.providerId}) ${entry.appRoot}`),
              { style: "bullet", empty: "Pruned 0 stale inventory entries." },
            ),
          ]),
        ]),
    ...(result.pruneFailures === undefined || result.pruneFailures.length === 0
      ? []
      : [
          uiSection("protected records", [
            uiRows(
              result.pruneFailures.map((failure) => ({
                label: `${failure.path}${failure.appId === undefined ? "" : ` (${failure.appId})`}`,
                tone: "warn" as const,
                detail: failure.message,
                remedy: failure.remediation,
              })),
            ),
          ]),
        ]),
  ];
  const hasErrors = (result.inventoryFailures?.length ?? 0) > 0 || (result.pruneFailures?.length ?? 0) > 0;
  const hasWarnings = (result.appliedStateIssues?.length ?? 0) > 0;
  return uiDocument({
    title: "Apps",
    ...(hasErrors ? { tone: "error" as const } : hasWarnings ? { tone: "warn" as const } : {}),
    blocks: [
      uiTable(
        ["APP", "STATUS", "PROVIDER", "SERVICES", "ROOT"],
        result.apps.map((app) => {
          const href = appRootHref(app.appRoot);
          return [
            app.appName,
            {
              text: `${app.status}${app.stale === true ? " (stale)" : ""}`,
              tone: appStatusTone(app.status, app.stale),
              glyph: true,
            },
            app.providerId,
            app.services.join(",") || "-",
            href === undefined ? app.appRoot : { text: app.appRoot, href },
          ];
        }),
        { empty: emptyText },
      ),
    ],
    ...(sections.length === 0 ? {} : { sections }),
    footer: `${result.apps.length} ${result.apps.length === 1 ? "app" : "apps"}`,
  });
};

export const renderPlainAppsListResult = (
  result: ListServicesResult,
  options?: { readonly filtered?: boolean },
): string => {
  const inventory = (() => {
    if (result.apps.length === 0) {
      return options?.filtered === true
        ? "No Lando apps match the filters."
        : "No Lando apps applied on this host.";
    }
    const header = ["APP", "STATUS", "PROVIDER", "SERVICES", "ROOT"];
    const rows = result.apps.map((app) => [
      app.appName,
      `${app.status}${app.stale === true ? " (stale)" : ""}`,
      app.providerId,
      app.services.join(",") || "-",
      app.appRoot,
    ]);
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
    const pad = (cells: ReadonlyArray<string>): string =>
      cells.map((c, i) => (i !== cells.length - 1 ? c.padEnd(widths[i] ?? 0) : c)).join("  ");
    return [pad(header), ...rows.map(pad)].join("\n");
  })();
  const parts = [inventory];
  for (const issue of result.appliedStateIssues ?? []) {
    parts.push(`Warning: ${issue.message} ${issue.remediation}`);
  }
  if (result.inventoryFailures !== undefined && result.inventoryFailures.length > 0) {
    const failures = result.inventoryFailures.map(
      (failure) =>
        `- ${failure.providerId}${failure.path === undefined ? "" : ` (${failure.path})`}: ${failure.message} ${failure.remediation}`,
    );
    parts.push(
      `Failed to read ${result.inventoryFailures.length} applied-state inventory ${result.inventoryFailures.length === 1 ? "source" : "sources"}:\n${failures.join("\n")}`,
    );
  }
  if (result.pruned !== undefined) {
    if (result.pruned.length === 0) {
      parts.push("Pruned 0 stale inventory entries.");
    } else {
      const entries = result.pruned.map((entry) => `- ${entry.appId} (${entry.providerId}) ${entry.appRoot}`);
      parts.push(
        `Pruned ${result.pruned.length} stale inventory ${result.pruned.length === 1 ? "entry" : "entries"}:\n${entries.join("\n")}`,
      );
    }
  }
  if (result.pruneFailures !== undefined && result.pruneFailures.length > 0) {
    const failures = result.pruneFailures.map(
      (failure) =>
        `- ${failure.path}${failure.appId === undefined ? "" : ` (${failure.appId})`}: ${failure.message} ${failure.remediation}`,
    );
    parts.push(
      `Protected ${result.pruneFailures.length} applied-state ${result.pruneFailures.length === 1 ? "record" : "records"} written by a newer Lando:\n${failures.join("\n")}`,
    );
  }
  return parts.join("\n");
};

export const renderAppsListResult = (
  result: ListServicesResult,
  _format: "json" | "table" = "table",
  ctx?: RenderContext,
  options?: { readonly filtered?: boolean },
): string =>
  renderUiResult(buildAppsListDocument(result, options), ctx, () =>
    renderPlainAppsListResult(result, options),
  );

const withCliListContext = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, Exclude<R, RuntimeCwd>> {
  const invocation = yield* CliInvocation;
  const explicitEnv = yield* HostEnvironment;
  const effectiveEnv =
    explicitEnv !== undefined
      ? explicitEnv
      : invocation !== processInvocationDefaults
        ? invocation.env
        : ((yield* resolveScopedHostEnv()) ?? invocation.env);
  const existingCwd = yield* Effect.serviceOption(RuntimeCwd);
  const effectiveCwd = Option.isSome(existingCwd) ? existingCwd.value : invocation.cwd;
  return yield* effect.pipe(
    Effect.provideService(HostEnvironment, effectiveEnv),
    Effect.provideService(RuntimeCwd, effectiveCwd),
  );
});

export const listServices = Effect.fn("AppsList.listServices")(
  (
    options: ListServicesOptions = {},
  ): Effect.Effect<ListServicesResult, CacheError | LandoCommandError, ConfigService> =>
    withCliListContext(listApps(options)),
);

export const listServicesWithPrune = Effect.fn("AppsList.listServicesWithPrune")(
  (
    options: ListServicesOptions = {},
  ): Effect.Effect<
    ListServicesResult,
    AppLockTimeoutError | CacheError | LandoCommandError | StateStoreError,
    ConfigService | FileSystem | PrivateFileAccessService | StateStore
  > => withCliListContext(listAppsWithPrune(options)),
);
