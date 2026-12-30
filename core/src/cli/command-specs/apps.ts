import {
  type AppsGcIntent,
  AppsGcReport,
  isHostOnlyRoot,
  isRecoveryOnlyRoot,
  prepareAppsGc,
} from "@lando/engine/operations/apps-gc";
import type { DestroyAppOptions } from "@lando/sdk/app";
import { CommandInputValidationError, MalformedCliFlagValueError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { buildAppsGcDocument, renderPlainAppsGcReport } from "../commands/apps-gc";
import {
  counted,
  countedRuntimeStorage,
  formatStorageBytes,
  recoveryHoldings,
  runtimeOutcomeIncomplete,
} from "../commands/apps-gc-rows";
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
  scratchDeletionQuestion,
} from "../commands/poweroff";
import { uiDocumentResult } from "../renderer-boundary";
import { confirmCommand } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";

const runtimeStorageConfirmationLines = (report: AppsGcReport): readonly string[] =>
  report.runtimeStorage.flatMap((row) => {
    const message = row.message === undefined ? "" : ` ${row.message}`;
    if (row.items.length === 0) {
      return row.message === undefined
        ? []
        : [`${row.provider}'s private runtime (${row.engine.endpoint}):${message}`];
    }
    const anonymous = row.items.filter((item) => item.kind === "anonymous-volume").length;
    const images = row.items.filter((item) => item.kind === "untagged-image").length;
    const size =
      row.totalBytes === undefined
        ? ""
        : ` (${row.sizesPartial === true ? "at least " : ""}${formatStorageBytes(row.totalBytes)})`;
    const reportOnly =
      row.reportOnlyVolumes.length === 0
        ? ""
        : ` Named volumes reported only are kept: ${row.reportOnlyVolumes.join(", ")}.`;
    return [
      `Also removes ${anonymous} dangling anonymous volume${anonymous === 1 ? "" : "s"} and ${images} untagged image${images === 1 ? "" : "s"}${size} from ${row.provider}'s private runtime (${row.engine.endpoint}).${reportOnly}${message}`,
    ];
  });

/** Scans that ended early while a provider had records or failed, so leftovers may be missing from the list. */
const incompleteScans = (report: AppsGcReport) =>
  report.scans.filter((scan) => !scan.complete && (scan.recordedState || scan.errorTag !== undefined));

/** The inventory lists nothing to delete, and nothing it could not read may hide something. */
const nothingToPrune = (report: AppsGcReport, purge: boolean): boolean =>
  report.candidates.every((root) => !purge && isRecoveryOnlyRoot(root)) &&
  report.orphanedDataRoots.length === 0 &&
  runtimeStorageConfirmationLines(report).length === 0 &&
  incompleteScans(report).length === 0 &&
  report.unreadableJournals.length === 0 &&
  !report.orphanScans.some((scan) => scan.status === "failed") &&
  !report.runtimeStorageScans.some((scan) => scan.status === "failed" || scan.reason === "unverified");

type MissingRoot = AppsGcReport["candidates"][number];

/** Why a prune keeps everything this root left, or undefined when it can delete some of it. */
const leftUnchanged = (root: MissingRoot, options: DestroyAppOptions): string | undefined => {
  if (root.foreignEngines !== undefined && root.foreignEngines.length > 0)
    return "its records name an engine Lando is not connected to";
  if (options.volumes && !root.fileSyncCopiesRemovable)
    return "Lando cannot remove its file-sync copies. Rerun without --volumes to remove everything else";
  return undefined;
};

const missingRootStep = (root: MissingRoot, options: DestroyAppOptions): string => {
  const kept = leftUnchanged(root, options);
  if (kept !== undefined) return `Leave ${root.root} unchanged, because ${kept}.`;
  if (isRecoveryOnlyRoot(root))
    return `${options.purgeSnapshots ? "Delete" : "Keep"} the listed backups of ${root.root}.`;
  const engineHeld = !isHostOnlyRoot(root);
  const deleted = [
    ...(engineHeld ? ["containers"] : []),
    ...(engineHeld && options.volumes ? ["data volumes", "file-sync copies"] : []),
    ...(engineHeld && options.purgeCaches ? ["cache volumes"] : []),
    ...(options.purgeCaches ? ["built images"] : []),
    ...(options.purgeSnapshots && root.recovery !== undefined ? ["checkpoints and snapshots"] : []),
    ...(options.providerId === undefined
      ? ["shell history", "app caches", "worker logs", "unfinished config update"]
      : []),
    ...(root.workerState ? ["host workers"] : []),
    ...(root.dataIdentity && options.volumes && options.providerId === undefined
      ? ["data-identity record"]
      : []),
  ];
  return `Delete the ${new Intl.ListFormat("en").format(deleted)} left by ${root.root}.`;
};

const appsGcSteps = (report: AppsGcReport, options: DestroyAppOptions): ReadonlyArray<string> => {
  const items = new Intl.ListFormat("en");
  return [
    "Remove records of finished accelerated starts.",
    ...report.candidates.map((root) => missingRootStep(root, options)),
    ...report.orphanedDataRoots.map(
      (row) =>
        `Remove ${items.format([counted(row.containers.length, "container"), counted(row.networks.length, "network")].filter((part) => part !== undefined))} left by the missing Lando data root ${row.dataRoot}.`,
    ),
    ...report.runtimeStorage
      .filter((row) => row.items.length > 0)
      .map(
        (row) => `Remove ${items.format(countedRuntimeStorage(row))} from ${row.provider}'s private runtime.`,
      ),
  ];
};

/** What `apps:gc --prune` asks, or undefined when its inventory found nothing to delete. */
export const appsGcQuestion = (report: AppsGcReport, options: DestroyAppOptions) => {
  const purge = options.purgeSnapshots === true && options.providerId === undefined;
  if (nothingToPrune(report, purge)) return undefined;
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
    ...(purge ? ["listed checkpoints and snapshots"] : []),
  ];
  const kept = [
    ...(options.volumes ? [] : ["data volumes and file-sync copies of app files"]),
    ...(options.volumes && keptCopies ? ["unsupported file-sync copies"] : []),
    ...(options.purgeCaches ? [] : ["cache volumes"]),
    ...(purge ? [] : ["checkpoints and snapshots"]),
  ];
  const candidates = report.candidates.map((root) => {
    const targets = root.journals.flatMap((journal) => journal.targets.map((target) => target.volumeName));
    const kept = leftUnchanged(root, options);
    const verb = (deletes: boolean | undefined) => (deletes && kept === undefined ? "Delete" : "Keep");
    const recovery =
      root.recovery === undefined ? [] : [`  ${verb(purge)} ${recoveryHoldings(root.recovery)}`];
    if (isRecoveryOnlyRoot(root)) return [root.root, ...recovery].join("\n");
    return [
      `${root.root}${root.providers.length === 0 ? "" : ` (${root.providers.join(", ")})`}`,
      ...(kept === undefined ? [] : [`  Leave unchanged, because ${kept}.`]),
      `  ${verb(true)} containers: ${root.services.join(", ") || "none observed"}`,
      `  ${verb(options.volumes)} data volumes: ${root.dataVolumes.join(", ") || "none observed"}`,
      `  ${verb(options.volumes)} file-sync copies: ${targets.join(", ") || "none recorded"}`,
      `  ${verb(options.purgeCaches)} cache volumes: ${root.cacheVolumes.join(", ") || "none observed"}`,
      ...recovery,
      `  ${verb(options.providerId === undefined)} shell history, app caches, worker logs, and any unfinished config update`,
      `  Recorded applied state: ${root.appliedState ? "yes" : "no"}; unfinished journals: ${root.journals.length}`,
      ...(root.ownershipMembers.length === 0
        ? []
        : [`  Ownership records: ${root.ownershipMembers.join(", ")}`]),
      ...(root.workerState ? [`  ${kept === undefined ? "Retire" : "Keep"} recorded host workers`] : []),
      ...(root.dataIdentity
        ? [
            `  Data-identity record: ${kept !== undefined ? "keep" : options.providerId !== undefined ? "keep (--provider)" : options.volumes ? "delete once no data volumes remain" : "keep with data volumes"}`,
          ]
        : []),
      ...(root.runtimeObserved ? [] : ["  Runtime not observed; live holdings are unknown."]),
    ].join("\n");
  });
  const message = [
    purge && report.candidates.length > 0 && report.candidates.every(isRecoveryOnlyRoot)
      ? "Delete the listed checkpoints and snapshots for these missing app roots?"
      : `Delete ${deleted.join(", ")} for these missing app roots?${kept.length === 0 ? "" : ` Keep ${kept.join(", ")}.`}`,
    ...candidates,
    ...(candidates.length === 0 ? ["(none)"] : []),
    ...(report.orphanedDataRoots.length === 0
      ? []
      : [
          `Also removes ${report.orphanedDataRoots.reduce((total, row) => total + row.containers.length, 0)} container(s) and ${report.orphanedDataRoots.reduce((total, row) => total + row.networks.length, 0)} network(s) left by Lando data roots that no longer exist (${report.orphanedDataRoots.map((row) => row.dataRoot).join(", ")}), with those containers' anonymous volumes. Named volumes are kept. Lando cannot tell a deleted data root from one on an unmounted disk or one that belongs to another WSL distro, container, or machine sharing this engine.`,
        ]),
    ...runtimeStorageConfirmationLines(report),
    ...incompleteScans(report).map((scan) => `${scan.providerId}: ${scan.message}`),
    "Remove completed accelerated-start journal documents (revalidated during the sweep).",
    ...(report.unreadableRecords.length === 0
      ? []
      : [`${report.unreadableRecords.length} app record(s) could not be read and are kept.`]),
    ...(report.unattributableRecords === 0
      ? []
      : [`Keep ${report.unattributableRecords} record(s) that name no app folder.`]),
    "Revalidate each root and its ownership before deletion; changed evidence is retained.",
  ].join("\n");
  return {
    message,
    steps: appsGcSteps(report, options),
    alternative: "or review the list with `lando apps:gc` first",
  };
};

export const runAppsGcCommand = Effect.fn("AppsGcCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const prune = booleanFlag(flags, "prune");
  const approved = stringArrayFlag(flags, "approve");
  if (approved.length > 0 && !prune)
    return yield* new CommandInputValidationError({
      target: "apps:gc",
      field: "approve",
      kind: "flag",
      reason: "requires",
      message: "apps:gc: --approve requires --prune.",
      remediation: "Run `lando apps:gc --prune --approve <token>` with a token from `lando apps:gc`.",
    });
  const provider = stringFlag(flags, "provider");
  const yes = booleanFlag(flags, "yes");
  const options: DestroyAppOptions = {
    ...(provider === undefined ? {} : { providerId: ProviderId.make(provider) }),
    volumes: booleanFlag(flags, "volumes") || booleanFlag(flags, "purge"),
    purgeCaches: booleanFlag(flags, "purge-caches"),
    purgeSnapshots: booleanFlag(flags, "purge"),
    yes,
  };
  const intent: AppsGcIntent = {
    prune,
    ...(approved.length === 0 ? {} : { approved }),
    orphansConfirmed: prune && approved.length === 0 && !yes,
  };
  const prepared = yield* prepareAppsGc(options, intent);
  if (!prune) return prepared.report;
  const question = approved.length === 0 ? appsGcQuestion(prepared.report, options) : undefined;
  if (question !== undefined) yield* confirmCommand(input, { commandId: "apps:gc", ...question });
  return yield* prepared.prune;
});

export const appsGcSpec: LandoCommandSpec<AppsGcReport> = {
  ...builtInMeta("apps:gc"),
  resultSchema: AppsGcReport,
  run: runAppsGcCommand,
  render: (report) => uiDocumentResult(buildAppsGcDocument(report), () => renderPlainAppsGcReport(report)),
  completion: (report) =>
    report.prune &&
    (report.unmatchedApprovals.length > 0 ||
      report.unreadableJournals.length > 0 ||
      report.orphans.some((orphan) => orphan.outcome === "failed" || orphan.outcome === "retained") ||
      report.runtimeStorageOutcomes.some(runtimeOutcomeIncomplete) ||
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
      yes: flags.yes === true,
      confirmScratchDeletion: (ids) =>
        confirmCommand(input, { commandId: "apps:poweroff", ...scratchDeletionQuestion(ids) }),
    });
  },
  render: (result) =>
    uiDocumentResult(buildPoweroffDocument(result), () => renderPlainPoweroffResult(result)),
};
