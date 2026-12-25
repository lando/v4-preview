import { dirname } from "node:path";
import { scopedLandofileRuntimeInputs, updateLandofileIncludes } from "@lando/engine/services/landofile-live";
import { includeAcquisitionView } from "@lando/landofile/include-layer-overlays";
import type { IncludeUpdateReport, LandofileIncludeDeps } from "@lando/landofile/includes";
import { buildLandofileLoadScope } from "@lando/landofile/pipeline/materialize";
import { prepareLandofileRootLayers, validatePreparedAuthoringLayers } from "@lando/landofile/root-compile";
import { findDiscoveredLandofilePath } from "@lando/landofile/service";
import type {
  ComposeKeyRejectedError,
  HostApprovalRequiredError,
  Lando3LandofileDetected,
  LandofileDialectMixError,
  LandofileFormConflictError,
  LandofileIncludeError,
  LandofileLoadError,
  LandofileLoadExpressionError,
  LandofileLockMismatchError,
  LandofileNotFoundError,
  LandofileParseError,
  LandofileSandboxError,
  LandofileTimeoutError,
  LandofileValidationError,
  ManagedFileTransactionError,
  NotImplementedError,
} from "@lando/sdk/errors";
import type { StateStore } from "@lando/sdk/services";
import { type UiDiffEntry, uiCallout, uiDiff, uiDocument, uiKv } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

export type {
  IncludeUpdateEntry,
  IncludeUpdateReport,
  IncludeUpdateStatus,
} from "@lando/landofile/includes";

export type AppIncludesUpdateFormat = "text" | "json";

const IncludeUpdateEntrySchema = Schema.Struct({
  source: Schema.String,
  version: Schema.optionalKey(Schema.String),
  resolved: Schema.String,
  checksum: Schema.String,
  status: Schema.Union([Schema.Literal("added"), Schema.Literal("updated"), Schema.Literal("unchanged")]),
});

export const AppIncludesUpdateResultSchema = Schema.Struct({
  lockfilePath: Schema.String,
  entries: Schema.Array(IncludeUpdateEntrySchema),
  removed: Schema.Array(Schema.String),
  drift: Schema.Boolean,
  wrote: Schema.Boolean,
  checkMode: Schema.Boolean,
  noNetwork: Schema.Boolean,
  requestedSources: Schema.Array(Schema.String),
});

export interface AppIncludesUpdateOptions {
  readonly check?: boolean;
  readonly cwd?: string;
  readonly deps?: LandofileIncludeDeps;
  readonly sources?: ReadonlyArray<string>;
  readonly noNetwork?: boolean;
}

export type AppIncludesUpdateError =
  | import("@lando/sdk/errors").ConfigExpressionError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | LandofileNotFoundError
  | LandofileParseError
  | LandofileFormConflictError
  | LandofileValidationError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | NotImplementedError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | ComposeKeyRejectedError
  | LandofileLoadExpressionError;

/**
 * Refresh every `includes:` and Compose `include:` lockfile entry for the current app's Landofile.
 * Discovers + parses the Landofile directly (no `LandofileService`), so the
 * command runs at the `minimal` bootstrap level and never pins against the
 * existing lock (that is exactly what `update` must override).
 */
export const appIncludesUpdate = Effect.fn("AppIncludesUpdate.update")(function* (
  options: AppIncludesUpdateOptions = {},
): Effect.fn.Return<IncludeUpdateReport, AppIncludesUpdateError, StateStore> {
  const { filePath } = yield* findDiscoveredLandofilePath(options.cwd);
  const appRoot = dirname(filePath);
  const includes = [];
  const composeIncludes: string[] = [];
  const inputs = yield* scopedLandofileRuntimeInputs;
  const root = yield* prepareLandofileRootLayers(appRoot, inputs);
  const { prepared, runtime } = root;
  const loadScope = {
    ...(yield* buildLandofileLoadScope(
      prepared.map(({ layer, landofile }) => ({
        file: layer.filePath,
        value: landofile.value,
        provenance: landofile.provenance,
      })),
      runtime.compilationContext?.env,
      runtime.pendingSites,
    )),
    recorder: runtime.recorder,
  };
  for (const { landofile: overlay } of prepared) {
    const landofile = includeAcquisitionView(overlay.value);
    includes.push(...(landofile.includes ?? []));
    composeIncludes.push(...(landofile.include ?? []));
  }
  return yield* updateLandofileIncludes({
    validate: validatePreparedAuthoringLayers(root, "all").pipe(Effect.asVoid),
    loadScope,
    layers: prepared,
    landofile: { includes, include: composeIncludes },
    appRoot,
    ...(options.check === true ? { check: true } : {}),
    ...(options.deps === undefined ? {} : { deps: options.deps }),
    ...(options.sources === undefined ? {} : { sources: options.sources }),
    ...(options.noNetwork === true ? { noNetwork: true } : {}),
  });
});

const summaryLine = (report: IncludeUpdateReport): string => {
  const counts = { added: 0, updated: 0, unchanged: 0 };
  for (const entry of report.entries) counts[entry.status] += 1;
  const verb = report.checkMode ? "would refresh" : report.wrote ? "refreshed" : "checked";
  const parts = [`${counts.added} added`, `${counts.updated} updated`, `${counts.unchanged} unchanged`];
  if (report.removed.length > 0) parts.push(`${report.removed.length} removed`);
  const scope = report.requestedSources.length > 0 ? ` for ${report.requestedSources.join(", ")}` : "";
  const offline = report.noNetwork ? " [offline]" : "";
  return `${report.lockfilePath}: ${verb} ${report.entries.length} include${report.entries.length === 1 ? "" : "s"}${scope}${offline} (${parts.join(", ")}).`;
};

const STATUS_GLYPH: Readonly<Record<IncludeUpdateReport["entries"][number]["status"], string>> = {
  added: "+",
  updated: "~",
  unchanged: "=",
};

export const renderIncludesUpdateResult = (
  report: IncludeUpdateReport,
  _format: AppIncludesUpdateFormat = "text",
  ctx?: RenderContext,
): string => {
  const counts = { added: 0, updated: 0, unchanged: 0 };
  for (const entry of report.entries) counts[entry.status] += 1;
  const countParts = Object.entries(counts).flatMap(([status, count]) =>
    count ? [`${count} ${status}`] : [],
  );
  if (report.removed.length > 0) countParts.push(`${report.removed.length} removed`);
  const diff: UiDiffEntry[] = [
    ...report.entries.map((entry) => ({
      kind:
        entry.status === "added"
          ? ("add" as const)
          : entry.status === "updated"
            ? ("change" as const)
            : ("unchanged" as const),
      path: entry.source,
      after: entry.resolved,
    })),
    ...report.removed.map((source) => ({
      kind: "remove" as const,
      path: source,
    })),
  ];
  return renderUiResult(
    uiDocument({
      title: report.checkMode
        ? report.drift
          ? "Includes lockfile out of date"
          : "Includes lockfile current"
        : report.wrote
          ? "Includes updated"
          : "Includes checked",
      tone: report.checkMode && report.drift ? "warn" : "ok",
      ...(report.noNetwork ? { subtitle: "offline" } : {}),
      blocks: [
        ...(report.checkMode && report.drift
          ? [uiCallout("Check mode — lockfile was not modified.", { tone: "warn", title: "Preview" })]
          : []),
        uiKv([
          { label: "Lockfile", value: report.lockfilePath },
          ...(report.requestedSources.length > 0
            ? [{ label: "Scope", value: report.requestedSources.join(", ") }]
            : []),
        ]),
        uiDiff(diff, { empty: "No remote includes to lock." }),
      ],
      ...(report.checkMode && report.drift ? { nextSteps: ["lando app:includes:update"] } : {}),
      ...(countParts.length === 0 ? {} : { footer: countParts.join(", ") }),
    }),
    ctx,
    () => {
      const lines = [summaryLine(report)];
      for (const entry of report.entries) {
        lines.push(`  ${STATUS_GLYPH[entry.status]} ${entry.source} -> ${entry.resolved}`);
      }
      for (const source of report.removed) lines.push(`  - ${source} (removed)`);
      if (report.entries.length === 0 && report.removed.length === 0) {
        lines.push("  (no remote includes to lock)");
      }
      if (report.checkMode && report.drift) {
        lines.push("Lockfile is out of date. Run `lando app:includes:update` to refresh it.");
      }
      return lines.join("\n");
    },
  );
};
