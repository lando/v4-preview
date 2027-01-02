import { existsSync } from "node:fs";
import type { ManagedRuntimeDirSeams } from "@lando/container-runtime/podman/managed-runtime-base";
import { type ColdConfigSnapshot, normalizeHostPlatform } from "@lando/paths";
import {
  type ConfigError,
  type HostChangeFailedError,
  type LandoInUseError,
  type PrivilegeError,
  UninstallContributionConflictError,
  type UninstallForgetEngineNeedsPurgeError,
  type UninstallForgetEngineUnknownError,
  type UninstallRelocatedStorageError,
  type UninstallUnattributableRecordsError,
  type UninstallUndoNeedsPurgeError,
  type UninstallUndoUnavailableError,
  type UninstallUndoUnknownError,
  type UninstallUnverifiedEnginesError,
  causeMessage,
} from "@lando/sdk/errors";
import {
  type HostUninstallOutcomeStatus,
  type HostUninstallStepStatus,
  type PurgeEngineClaim,
  PurgeEngineClaim as PurgeEngineClaimSchema,
  type PurgeForgottenEngine,
  PurgeForgottenEngine as PurgeForgottenEngineSchema,
  UninstallPlanStep as UninstallPlanStepSchema,
  UninstallStepResult,
} from "@lando/sdk/schema";
import { PrivilegeService, ProcessRunner } from "@lando/sdk/services";
import { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { type Context, Effect, Option, Result, Schema, type Scope } from "effect";
import { configRootFailure } from "../config/roots.ts";
import { privilegePurpose } from "../host-changes/plan.ts";
import {
  type HostChangeReceiptStore,
  hostChangeReceiptsFile,
  makeHostChangeReceiptStore,
} from "../host-changes/receipts.ts";
import { PurgeEngineReport } from "../install/purge-engine-report";
import { refuseRelocatedManagedStorage } from "../install/relocated-storage-refusal";
import { type HostMaintainersTeardown, HostMaintenanceRegistry } from "../runtime/host-maintenance";
import type { ManagedProviderMachineClassification } from "../runtime/managed-provider-machine";
import { CORE_VERSION } from "../version.ts";
import { type ElevateCapability, conflictResultStep, independentUndoStepId } from "./uninstall-contributions";
import { executeUninstall, undoRedactor } from "./uninstall-execution";
import { defaultTeardownHostProxySessions } from "./uninstall-execution-defaults";
import {
  type UnreadableReceipts,
  stepNeedsPrivilege,
  validateUndoSelection,
} from "./uninstall-host-changes.ts";
import { canonicalRoot, uninstallFallbackPaths, uninstallPaths } from "./uninstall-input";
import { buildUninstallPlanWithContributions } from "./uninstall-plan";
import { type UninstallPlanBuild, presentUninstallPlan } from "./uninstall-plan-protection";
import { validateForgetEngines } from "./uninstall-purge-claims.ts";

export { plural } from "../install/uninstall-cleanup-error";
export { contributedStepId } from "./uninstall-contributions";
export { buildUninstallPlan } from "./uninstall-plan";
export {
  type RemoveRuntimeDirDeps,
  chmodTreeUserWritable,
  defaultRemoveRuntimeDir,
  managedPodmanUnshareRmInvocation,
} from "./uninstall-runtime-dir";
export {
  formatUninstallRuntimeDirStepError,
  leftoverUninstallRuntimeDirError,
  uninstallRuntimeDirRemediation,
} from "./uninstall-runtime-error";
export { PurgeEngineReport };

export type UninstallStepStatus = typeof HostUninstallStepStatus.Type;
export type UninstallStepOutcome = typeof HostUninstallOutcomeStatus.Type;
export type UninstallMode = "keep-data" | "purge";

export type UninstallPlanStep = typeof UninstallPlanStepSchema.Type;

export interface DiscoveredApp {
  readonly appId: string;
  readonly appName: string;
  readonly providerId: string;
  readonly appRoot: string;
  readonly services: ReadonlyArray<string>;
}

/** A recorded resource that names no engine: no waiver can cover it. */
export interface UnattributableRecord {
  readonly providerId: string;
  readonly kind: "applied-plan" | "inventory";
  readonly appRoots: ReadonlyArray<string>;
  readonly resources: number;
}

export interface PreparedUninstallCleanup {
  readonly apps: readonly DiscoveredApp[];
  readonly detail: string;
  /** Records purge cannot attribute to an engine, so it may not drop them. */
  readonly unattributable?: ReadonlyArray<UnattributableRecord>;
  /** Engines this data root recorded that the connected engine cannot account for. */
  readonly claims?: ReadonlyArray<PurgeEngineClaim>;
  /** Engines whose records the cleanup dropped under an explicit waiver. */
  readonly forgotten?: () => ReadonlyArray<PurgeForgottenEngine>;
  /** One entry per engine purge inspected or cleaned, with its cleanup result once run. */
  readonly engines?: () => ReadonlyArray<PurgeEngineReport>;
  readonly cleanup: () => Promise<string>;
}

export interface UninstallOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Host/test override for the runtime base filesystem used by teardown resolution. */
  readonly runtimeDirSeams?: ManagedRuntimeDirSeams;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
  readonly keepData?: boolean;
  readonly purge?: boolean;
  /** Recorded engine claim ids this purge explicitly waives; their records are dropped, not swept. */
  readonly forgetEngines?: ReadonlyArray<string>;
  readonly userDataRoot?: string;
  readonly userCacheRoot?: string;
  readonly userConfRoot?: string;
  readonly exists?: (path: string) => boolean;
  readonly remove?: (path: string) => Promise<void>;
  readonly teardownRuntimeService?: (userDataRoot: string) => Promise<HostMaintainersTeardown>;
  readonly readManagedProviderMachine?: (userDataRoot: string) => ManagedProviderMachineClassification;
  readonly teardownProviderMachines?: (
    userDataRoot: string,
  ) => Promise<{ readonly removed: boolean; readonly name?: string }>;
  readonly teardownHostProxySessions?: (
    userDataRoot: string,
    removeDir?: (path: string) => Promise<void>,
  ) => Promise<void>;
  readonly listDiscoveredApps?: (
    userDataRoot: string,
    userCacheRoot: string,
  ) => Promise<ReadonlyArray<DiscoveredApp>>;
  /** Builds the purge plan. The waiver is passed at plan time because the hooks' sweeps are. */
  readonly prepareResourceCleanup?: (
    dataRoot: string,
    cacheRoot: string,
    forgetEngines?: ReadonlyArray<string>,
  ) => Promise<PreparedUninstallCleanup>;
  readonly cleanupDiscoveredApps?: (
    apps: ReadonlyArray<DiscoveredApp>,
    userCacheRoot: string,
  ) => Promise<string> | Promise<void>;
  readonly reportFallbackDir?: string;
  /** Host changes whose `separate` undo should run; `all` names every one. */
  readonly undo?: ReadonlyArray<string>;
  /** Test override; production reads the receipts under the user data root. */
  readonly hostChangeReceipts?: HostChangeReceiptStore;
  readonly shellProfilePath?: string;
  /** Test override; production uses PrivilegeService.elevate when present. */
  readonly elevate?: (
    command: ReadonlyArray<string>,
  ) => Promise<{ readonly exitCode: number; readonly stdout?: string; readonly stderr?: string }>;
  readonly readText?: (path: string) => string;
  readonly writeText?: (path: string, content: string) => Promise<void> | void;
  readonly terminateRuntimeBinProcesses?: (runtimeDir: string) => Promise<void>;
}

export const UninstallResultSchema = Schema.Struct({
  dryRun: Schema.Boolean,
  refused: Schema.Boolean,
  mode: Schema.Literals(["keep-data", "purge"]),
  failed: Schema.Boolean,
  reportPath: Schema.optionalKey(Schema.String),
  steps: Schema.Array(Schema.Union([UninstallPlanStepSchema, UninstallStepResult])),
  unverifiedEngines: Schema.optionalKey(Schema.Array(PurgeEngineClaimSchema)).annotate({
    description: "Engines this data root recorded that the connected engine cannot verify.",
  }),
  unattributableRecords: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        providerId: Schema.String,
        kind: Schema.String,
        appRoots: Schema.Array(Schema.String),
        resources: Schema.Number,
      }),
    ),
  ).annotate({
    description: "Records that name no engine; `--forget-engine` cannot waive them.",
  }),
  forgottenEngines: Schema.optionalKey(Schema.Array(PurgeForgottenEngineSchema)).annotate({
    description: "Engines whose records an explicit `--forget-engine` dropped; nothing was removed there.",
  }),
  engines: Schema.optionalKey(Schema.Array(PurgeEngineReport)).annotate({
    description: "One entry per engine purge inspected or cleaned, with its cleanup result.",
  }),
});
export type UninstallResult = typeof UninstallResultSchema.Type;

export interface UninstallReport {
  readonly status: "completed" | "failed";
  readonly mode: UninstallMode;
  readonly updatedAt: string;
  readonly steps: ReadonlyArray<UninstallStepResult>;
  readonly engines?: ReadonlyArray<PurgeEngineReport>;
}

const toElevateCapability = (
  options: UninstallOptions,
  privilege: Option.Option<Context.Service.Shape<typeof PrivilegeService>>,
): ElevateCapability | undefined => {
  if (options.elevate !== undefined) {
    const elevate = options.elevate;
    return (command) =>
      Effect.tryPromise({
        try: async () => {
          const result = await elevate(command);
          return {
            exitCode: result.exitCode,
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
          };
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) =>
          Effect.succeed({
            exitCode: 1,
            stdout: "",
            stderr: causeMessage(cause),
          }),
        ),
      );
  }
  if (Option.isSome(privilege)) return privilege.value.elevate;
  return undefined;
};

/** What the owned contributed steps that run a command as root undo, as one readable clause. */
const privilegedPurpose = (build: UninstallPlanBuild): string | undefined => {
  const summaries = build.steps.flatMap((step) => {
    const binding = build.contributionBindings.get(step.id);
    if (step.status !== "owned" || binding === undefined || !stepNeedsPrivilege(binding.localStep)) return [];
    return [binding.localStep.change?.summary ?? `undo ${step.label}`];
  });
  return summaries.length === 0 ? undefined : privilegePurpose(summaries);
};

const runUninstall = Effect.fn("AppOperation.uninstall")(function* (
  options: UninstallOptions = {},
  coldConfig?: ColdConfigSnapshot,
): Effect.fn.Return<
  UninstallResult,
  | ConfigError
  | UninstallUndoNeedsPurgeError
  | UninstallUndoUnavailableError
  | UninstallUndoUnknownError
  | UninstallForgetEngineNeedsPurgeError
  | UninstallForgetEngineUnknownError
  | UninstallUnverifiedEnginesError
  | UninstallUnattributableRecordsError
  | UninstallRelocatedStorageError
  | PrivilegeError
  | HostChangeFailedError
  | LandoInUseError,
  PrivateFileAccessService | Scope.Scope
> {
  const paths = yield* Effect.try({
    try: () => uninstallPaths(options, coldConfig),
    catch: configRootFailure,
  });
  const dryRun = options.dryRun === true;
  const lock = dryRun ? undefined : yield* holdExclusiveLandoUse(paths.roots.userDataRoot);
  let fallbackLock: Effect.Success<ReturnType<typeof holdExclusiveLandoUse>> | undefined;
  if (!dryRun && options.yes === true && options.purge === true) {
    const fallback = yield* Effect.try({
      try: () => uninstallFallbackPaths(options).roots.userDataRoot,
      catch: configRootFailure,
    });
    if (canonicalRoot(fallback) !== canonicalRoot(paths.roots.userDataRoot)) {
      // Removing config.yml can send a concurrent command to the fallback root.
      const fallbackExisted = existsSync(fallback);
      fallbackLock = yield* holdExclusiveLandoUse(fallback);
      fallbackLock.retireDataRoot(fallbackExisted ? null : fallback);
    }
  }
  const hostMaintenanceRegistry = yield* Effect.serviceOption(HostMaintenanceRegistry);
  const privilege = yield* Effect.serviceOption(PrivilegeService);
  const runner = Option.getOrUndefined(yield* Effect.serviceOption(ProcessRunner));
  const privateFileAccess = yield* PrivateFileAccessService;
  const elevateEffect = toElevateCapability(options, privilege);
  const elevate =
    options.elevate ??
    (elevateEffect === undefined
      ? undefined
      : (command: ReadonlyArray<string>) => Effect.runPromise(elevateEffect(command)));
  const teardownHostProxySessions =
    options.teardownHostProxySessions ??
    ((_userDataRoot, removeDir) => defaultTeardownHostProxySessions(paths, privateFileAccess, removeDir));
  const resolvedOptions = {
    ...options,
    paths,
    ...(elevate === undefined ? {} : { elevate }),
    teardownHostProxySessions,
  };
  const yes = options.yes === true;
  const requestedMode: UninstallMode | undefined =
    options.purge === true ? "purge" : options.keepData === true ? "keep-data" : undefined;
  const mode = requestedMode ?? "keep-data";
  const platform = normalizeHostPlatform();
  const stateStore = makeStateStore({ privateFileAccess, roots: paths.roots, writer: CORE_VERSION });
  const receiptStore = options.hostChangeReceipts ?? makeHostChangeReceiptStore(stateStore);
  // Every check that can refuse runs before anything changes. Unreadable receipts degrade the
  // plan to no recorded undo; they never stop the uninstall that would remove them.
  const listed = yield* Effect.result(receiptStore.list);
  const receipts = Result.isSuccess(listed) ? listed.success : [];
  const unreadableReceipts: UnreadableReceipts | undefined = Result.isFailure(listed)
    ? {
        file: hostChangeReceiptsFile(paths.roots.userDataRoot),
        reason: undoRedactor.redactString(listed.failure.message),
      }
    : undefined;
  const registry = Option.getOrUndefined(hostMaintenanceRegistry);
  yield* validateUndoSelection(receipts, options.undo ?? [], mode, {
    independentIds:
      registry?.maintainers.flatMap(({ pluginId, uninstall }) =>
        (uninstall?.undoSteps ?? []).map((id) => independentUndoStepId(pluginId, id)),
      ) ?? [],
    ...(unreadableReceipts === undefined ? {} : { unreadable: unreadableReceipts }),
  });
  const forgetEngines = options.forgetEngines ?? [];
  if (forgetEngines.length > 0 && mode !== "purge")
    // The engine list is unknown until the plan is built, but `--forget-engine` without `--purge`
    // can never be valid, so refuse before reading anything.
    yield* validateForgetEngines([], forgetEngines, mode);
  if (!dryRun && yes && mode === "purge" && process.platform === "linux")
    yield* refuseRelocatedManagedStorage(paths);

  const maintenance = { platform, receipts, state: { paths, privateFileAccess, stateStore } };
  if (!dryRun && yes) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const planBuild = yield* Effect.promise(() =>
          buildUninstallPlanWithContributions(
            resolvedOptions,
            mode,
            maintenance,
            hostMaintenanceRegistry,
            unreadableReceipts,
          ).catch((cause: unknown) => {
            if (cause instanceof UninstallContributionConflictError) return undefined;
            throw cause;
          }),
        );
        if (mode === "purge" && process.platform === "linux") yield* refuseRelocatedManagedStorage(paths);
        yield* validateForgetEngines(
          planBuild?.resourceCleanup?.claims ?? [],
          forgetEngines,
          mode,
          planBuild?.resourceCleanup?.unattributable ?? [],
        );
        // One administrator session for every privileged step, opened before the first one runs.
        let sessionElevate = elevateEffect;
        const purpose = planBuild === undefined ? undefined : privilegedPurpose(planBuild);
        if (purpose !== undefined && options.elevate === undefined && Option.isSome(privilege)) {
          sessionElevate = (yield* privilege.value.openSession(purpose)).elevate;
        }
        let pending: Promise<UninstallResult> | undefined;
        return yield* Effect.promise(
          (signal) =>
            (pending = executeUninstall(resolvedOptions, mode, hostMaintenanceRegistry, sessionElevate, {
              maintenance,
              receiptStore,
              signal,
              ...(lock === undefined ? {} : { lock }),
              ...(fallbackLock === undefined ? {} : { fallbackLock }),
              ...(runner === undefined ? {} : { runner }),
              ...(planBuild === undefined ? {} : { planBuild }),
            })),
        ).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              await pending?.then(
                () => undefined,
                () => undefined,
              );
            }),
          ),
        );
      }),
    );
  }

  try {
    const built = yield* Effect.promise(() =>
      buildUninstallPlanWithContributions(
        resolvedOptions,
        mode,
        maintenance,
        hostMaintenanceRegistry,
        unreadableReceipts,
      ),
    );
    const claims = built.resourceCleanup?.claims ?? [];
    const unattributable = built.resourceCleanup?.unattributable ?? [];
    const engines = built.resourceCleanup?.engines?.() ?? [];
    if (!dryRun) yield* validateForgetEngines(claims, forgetEngines, mode, unattributable);
    return {
      dryRun,
      refused: !dryRun && !yes,
      mode,
      failed: false,
      steps: presentUninstallPlan(built),
      ...(claims.length === 0 ? {} : { unverifiedEngines: [...claims] }),
      ...(unattributable.length === 0 ? {} : { unattributableRecords: [...unattributable] }),
      ...(engines.length === 0 ? {} : { engines: [...engines] }),
    };
  } catch (cause) {
    if (cause instanceof UninstallContributionConflictError) {
      return {
        dryRun,
        refused: false,
        mode,
        failed: true,
        steps: [conflictResultStep(cause)],
      };
    }
    throw cause;
  }
});

export const uninstall = (options?: UninstallOptions, coldConfig?: ColdConfigSnapshot) =>
  Effect.scoped(runUninstall(options, coldConfig));
