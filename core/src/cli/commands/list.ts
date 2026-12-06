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
import { RuntimeCwd } from "@lando/engine/runtime/cwd";
import { resolveScopedHostEnv } from "@lando/engine/services/host-execution-context";
import { hasC0OrDel, hyperlink } from "@lando/renderer/console-layout";
import type { AppLockTimeoutError, CacheError, LandoCommandError, StateStoreError } from "@lando/sdk/errors";
import { type ConfigService, type FileSystem, HostEnvironment, type StateStore } from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { CliInvocation, processInvocationDefaults } from "../../runtime/invocation-context";
import { type RenderContext, contextAllowsHyperlinks } from "../renderer-boundary";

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

const linkAppRoot = (appRoot: string): string => {
  if (appRoot.length === 0 || !isAbsolute(appRoot) || hasC0OrDel(appRoot)) return appRoot;
  return hyperlink(appRoot, pathToFileURL(appRoot).href);
};

export const renderAppsListResult = (
  result: ListServicesResult,
  _format: "json" | "table" = "table",
  ctx?: RenderContext,
  options?: { readonly filtered?: boolean },
): string => {
  const linkRoots = contextAllowsHyperlinks(ctx);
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
      cells
        .map((c, i) => {
          if (i !== cells.length - 1) return c.padEnd(widths[i] ?? 0);
          return linkRoots ? linkAppRoot(c) : c;
        })
        .join("  ");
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
