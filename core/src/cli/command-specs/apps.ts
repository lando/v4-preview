import { AppsGcReport, prepareAppsGc } from "@lando/engine/operations/apps-gc";
import type { DestroyAppOptions } from "@lando/sdk/app";
import { MalformedCliFlagValueError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { buildAppsGcDocument, renderPlainAppsGcReport } from "../commands/apps-gc";
import {
  APPS_LIST_STATUSES,
  AppsListResultSchema,
  type AppsListStatus,
  type ListServicesResult,
  buildAppsListDocument,
  listServices,
  listServicesWithPrune,
  renderPlainAppsListResult,
} from "../commands/list";
import {
  type PoweroffResult,
  PoweroffResultSchema,
  buildPoweroffDocument,
  poweroff,
  renderPlainPoweroffResult,
} from "../commands/poweroff";
import { uiDocumentResult } from "../renderer-boundary";
import { requireConfirmation } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";

export const appsGcConfirmation = (report: AppsGcReport, options: DestroyAppOptions): string => {
  const keptCopies = report.candidates.some((root) => !root.fileSyncCopiesRemovable);
  const deleted = [
    "containers",
    ...(options.volumes
      ? [
          keptCopies
            ? "data volumes and supported file-sync copies of app files (unsupported roots fail before deletion)"
            : "data volumes and file-sync copies of app files",
        ]
      : []),
    ...(options.purgeCaches ? ["cache volumes and built images"] : []),
    ...(options.purgeSnapshots ? ["snapshots"] : []),
  ];
  const kept = [
    ...(options.volumes ? [] : ["data volumes and file-sync copies of app files"]),
    ...(options.volumes && keptCopies ? ["unsupported file-sync copies"] : []),
    ...(options.purgeCaches ? [] : ["cache volumes"]),
    ...(options.purgeSnapshots ? [] : ["snapshots"]),
  ];
  const candidates = report.candidates.map((root) => {
    const targets = root.journals.flatMap((journal) => journal.targets.map((target) => target.volumeName));
    return [
      `${root.root} (${root.providers.join(", ")})`,
      `  Delete containers: ${root.services.join(", ") || "none observed"}`,
      `  ${options.volumes ? "Delete" : "Keep"} data volumes: ${root.dataVolumes.join(", ") || "none observed"}`,
      `  ${options.volumes && root.fileSyncCopiesRemovable ? "Delete" : "Keep"} file-sync copies: ${targets.join(", ") || "none recorded"}${root.fileSyncCopiesRemovable ? "" : "; Lando cannot remove this provider's file-sync copies of a deleted app yet. Rerun without --volumes to remove everything else."}`,
      `  ${options.purgeCaches ? "Delete" : "Keep"} cache volumes: ${root.cacheVolumes.join(", ") || "none observed"}`,
      `  Recorded applied state: ${root.appliedState ? "yes" : "no"}; unfinished journals: ${root.journals.length}`,
      ...(root.runtimeObserved ? [] : ["  Runtime not observed; live holdings are unknown."]),
    ].join("\n");
  });
  return [
    `Delete ${deleted.join(", ")} for these missing app roots?${kept.length === 0 ? "" : ` Keep ${kept.join(", ")}.`}`,
    ...candidates,
    ...(candidates.length === 0 ? ["(none)"] : []),
    `Snapshots are not inventoried here; ${options.purgeSnapshots ? "delete candidate roots' snapshots" : "keep snapshots"}.`,
    ...report.scans
      .filter((scan) => !scan.complete && (scan.recordedState || scan.errorTag !== undefined))
      .map((scan) => `${scan.providerId}: ${scan.message}`),
    "Remove completed accelerated-start journal documents (revalidated during the sweep).",
    "Revalidate each root and its ownership before deletion; changed evidence is retained.",
  ].join("\n");
};

export const runAppsGcCommand = Effect.fn("AppsGcCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const provider = stringFlag(flags, "provider");
  const options: DestroyAppOptions = {
    ...(provider === undefined ? {} : { providerId: ProviderId.make(provider) }),
    volumes: booleanFlag(flags, "volumes") || booleanFlag(flags, "purge"),
    purgeCaches: booleanFlag(flags, "purge-caches"),
    purgeSnapshots: booleanFlag(flags, "purge"),
    yes: booleanFlag(flags, "yes"),
  };
  const prepared = yield* prepareAppsGc(options, { prune: booleanFlag(flags, "prune") });
  if (!booleanFlag(flags, "prune")) return prepared.report;
  yield* requireConfirmation({
    yes: options.yes === true,
    message: appsGcConfirmation(prepared.report, options),
  });
  return yield* prepared.prune;
});

export const appsGcSpec: LandoCommandSpec<AppsGcReport> = {
  ...builtInMeta("apps:gc"),
  resultSchema: AppsGcReport,
  run: runAppsGcCommand,
  render: (report) => uiDocumentResult(buildAppsGcDocument(report), () => renderPlainAppsGcReport(report)),
  completion: (report) =>
    report.prune &&
    (report.unreadableJournals.length > 0 ||
      report.roots.some(
        (root) => root.confirmed && (root.outcome === "failed" || root.outcome === "retained"),
      ))
      ? { ok: false, exitCode: 1 }
      : { ok: true, exitCode: 0 },
};

const isAppsListStatus = (value: string): value is AppsListStatus =>
  (APPS_LIST_STATUSES as readonly string[]).includes(value);

const invalidStatusError = (): MalformedCliFlagValueError =>
  new MalformedCliFlagValueError({
    message: "--status has a malformed value.",
    flag: "status",
    issue: "invalid_option",
    remediation: `Supply --status with one of: ${APPS_LIST_STATUSES.join(", ")}.`,
  });

export const appsListPathFromInput = (input: unknown): string | undefined =>
  stringFlag(specFlagsOf(input), "path");

export const appsListHasFiltersFromInput = (input: unknown): boolean => {
  const flags = specFlagsOf(input);
  return stringFlag(flags, "path") !== undefined || stringArrayFlag(flags, "status").length > 0;
};

export const appsListStatusFromInput = (input: unknown): ReadonlyArray<AppsListStatus> | undefined => {
  const values = stringArrayFlag(specFlagsOf(input), "status");
  if (values.length === 0) return undefined;
  if (!values.every(isAppsListStatus)) throw invalidStatusError();
  return values;
};

export const appsListPruneFromInput = (input: unknown): boolean => booleanFlag(specFlagsOf(input), "prune");

export const appsListIncludeScratchFromInput = (input: unknown): boolean => {
  const flags = specFlagsOf(input);
  return booleanFlag(flags, "include-scratch") || booleanFlag(flags, "all");
};

export const listSpec: LandoCommandSpec<ListServicesResult> = {
  ...builtInMeta("apps:list"),
  resultSchema: AppsListResultSchema,
  run: Effect.fn("ListCommand.run")(function* (input: unknown) {
    const path = appsListPathFromInput(input);
    const status = yield* Effect.try({
      try: () => appsListStatusFromInput(input),
      catch: (error) => (error instanceof MalformedCliFlagValueError ? error : invalidStatusError()),
    });
    const prune = appsListPruneFromInput(input);
    const includeScratch = appsListIncludeScratchFromInput(input);
    const options = {
      ...(path === undefined ? {} : { path }),
      ...(status === undefined ? {} : { status }),
      ...(includeScratch ? { includeScratch: true } : {}),
    };
    return yield* prune ? listServicesWithPrune(options) : listServices(options);
  }),
  render: (result, input) => {
    const filtered = appsListHasFiltersFromInput(input);
    return uiDocumentResult(buildAppsListDocument(result, { filtered }), () =>
      renderPlainAppsListResult(result, { filtered }),
    );
  },
  completion: (result) =>
    (result.pruneFailures !== undefined && result.pruneFailures.length > 0) ||
    (result.inventoryFailures !== undefined && result.inventoryFailures.length > 0)
      ? { ok: false, exitCode: 1 }
      : { ok: true, exitCode: 0 },
};

export const poweroffSpec: LandoCommandSpec<PoweroffResult> = {
  ...builtInMeta("apps:poweroff"),
  resultSchema: PoweroffResultSchema,
  run: (input) => {
    const flags = specFlagsOf(input);
    return poweroff({
      keepGlobal: flags["keep-global"] === true,
      keepScratch: flags["keep-scratch"] === true,
    });
  },
  render: (result) =>
    uiDocumentResult(buildPoweroffDocument(result), () => renderPlainPoweroffResult(result)),
};
