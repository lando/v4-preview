import { existsSync, readdirSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isPathWithin, normalizeHostPlatform } from "@lando/paths";
import { createStandaloneRedactor } from "@lando/redaction";
import { causeMessage, isErrnoCode } from "@lando/sdk/errors";
import type { HostChangeReceipt, UninstallStepResult } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import type { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { type Context, Effect, type Option } from "effect";
import { inspectShellenvBlocks } from "../host/shell-profile";
import { hostChangeStepRunner } from "../host-changes/apply.ts";
import type { HostChangeReceiptStore } from "../host-changes/receipts.ts";
import { installWorkspace } from "../install/previous-builds";
import type { PurgeEngineResult } from "../install/purge-engine-report";
import {
  UninstallRelocatedStorageError,
  inspectUninstallStorage,
  relocatedStorageRefusalDetail,
} from "../install/relocated-storage-refusal";
import { type HostMaintenanceRegistryShape, notStoppedMessage } from "../runtime/host-maintenance";
import { teardownManagedProviderMachine } from "../runtime/managed-provider-machine";
import type { UninstallMode, UninstallOptions, UninstallPlanStep, UninstallResult } from "./uninstall";
import {
  type ElevateCapability,
  UninstallContributionConflictError,
  conflictResultStep,
  contributionBlocksUserDataRoot,
  executeHostUninstallContribution,
} from "./uninstall-contributions";
import {
  defaultRemove,
  defaultTeardownRuntimeService,
  defaultWriteText,
} from "./uninstall-execution-defaults";
import { GIT_IGNORE_STEP, removeGitIgnoreBlock } from "./uninstall-git-ignore.ts";
import {
  type LocatedUninstall,
  canonicalRoot,
  defaultReadText,
  ownsShellenvRoot,
  tryReadText,
  uninstallShellProfiles,
} from "./uninstall-input";
import { retireInstalledFiles } from "./uninstall-install-files";
import { buildUninstallPlanWithContributions } from "./uninstall-plan";
import {
  RETAIN_INSTALL_DETAIL,
  type UninstallPlanBuild,
  canonicalPurgeTarget,
  refusalDetail,
  skippedSweepDetail,
} from "./uninstall-plan-protection";
import {
  type PurgeProtection,
  type ResolvedProtectedPath,
  UninstallProtectedPathError,
  keptDetail,
  overlappingHoles,
  removeExcept,
} from "./uninstall-protected-paths.ts";
import { fallbackUninstallReportPath, uninstallReportPath, writeUninstallReport } from "./uninstall-report";
import { defaultTerminateRuntimeBinProcesses } from "./uninstall-runtime-dir";
import { UninstallRuntimeDirError, formatUninstallRuntimeDirStepError } from "./uninstall-runtime-error";
import { removeUninstallRuntime } from "./uninstall-runtime-removal";

const skippedStepResult = (step: UninstallPlanStep): UninstallStepResult => {
  switch (step.status) {
    case "manual":
    case "user-owned":
      return { ...step, outcome: "manual" };
    case "owned":
    case "skipped":
      return { ...step, outcome: "skipped" };
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
};

const MANAGED_BIN_ENTRY_NAMES = new Set([
  "mutagen",
  "mutagen.exe",
  "mutagen-agents",
  "mkcert",
  "mkcert.exe",
  "mkcert.sha256",
  ".mkcert.version",
]);

const literalHole = (path: string): ResolvedProtectedPath => ({
  path,
  canonical: join(canonicalRoot(dirname(path)), basename(path)),
  literal: true,
});

const foreignBinEntries = (
  binDir: string,
  managed: ReadonlySet<string>,
): readonly ResolvedProtectedPath[] => {
  let names: string[];
  try {
    names = readdirSync(binDir);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return [];
    throw cause;
  }
  const canonical = canonicalRoot(binDir);
  return names
    .filter((name) => !managed.has(join(canonical, name)))
    .map((name) => ({ path: join(binDir, name), canonical: join(canonical, name), literal: true }));
};

/** What the uninstall entry resolved before execution: receipts, and the plan it already built. */
interface UninstallExecution {
  readonly receipts: ReadonlyArray<HostChangeReceipt>;
  readonly receiptStore?: HostChangeReceiptStore;
  readonly runner?: Context.Service.Shape<typeof ProcessRunner>;
  readonly planBuild?: UninstallPlanBuild;
  readonly lock?: Effect.Success<ReturnType<typeof holdExclusiveLandoUse>>;
  readonly fallbackSentinel?: string;
  readonly signal: AbortSignal;
}

export const undoRedactor = createStandaloneRedactor("secrets");

export const executeUninstall = async (
  options: LocatedUninstall & Required<Pick<UninstallOptions, "teardownHostProxySessions">>,
  mode: UninstallMode,
  hostMaintenanceRegistry: Option.Option<HostMaintenanceRegistryShape>,
  elevateEffect: ElevateCapability | undefined,
  execution: UninstallExecution,
): Promise<UninstallResult> => {
  const { paths } = options;
  const { userDataRoot, userCacheRoot } = paths.roots;
  const platform = normalizeHostPlatform();
  const removeInstallFile = options.remove ?? ((path: string) => rm(path, { force: true }));
  const exists = options.exists ?? ((path: string) => existsSync(path));
  const readText = options.readText ?? defaultReadText;
  const writeText = options.writeText ?? defaultWriteText;
  const terminateRuntimeBinProcesses =
    options.terminateRuntimeBinProcesses ?? defaultTerminateRuntimeBinProcesses;
  const teardownRuntimeService =
    options.teardownRuntimeService ??
    (() => defaultTeardownRuntimeService(hostMaintenanceRegistry, paths, options.env ?? process.env));
  let hostProcesses: Promise<void> | undefined;
  // Whichever of the runtime and the plugin binaries is removed first, their processes stop once, before it.
  const stopHostProcesses = () => {
    hostProcesses ??= teardownRuntimeService(userDataRoot).then((result) => {
      const problem = notStoppedMessage(result, "lando uninstall --purge");
      if (problem !== undefined) throw new Error(problem);
    });
    return hostProcesses;
  };
  const teardownProviderMachines =
    options.teardownProviderMachines ?? ((root: string) => teardownManagedProviderMachine(root));
  const failureText = (cause: unknown): string =>
    cause instanceof UninstallRelocatedStorageError
      ? relocatedStorageRefusalDetail(cause)
      : causeMessage(cause);

  let planBuild: UninstallPlanBuild;
  try {
    planBuild =
      execution.planBuild ??
      (await buildUninstallPlanWithContributions(
        options,
        mode,
        platform,
        hostMaintenanceRegistry,
        execution.receipts,
      ));
  } catch (cause) {
    if (cause instanceof UninstallContributionConflictError) {
      const step = conflictResultStep(cause);
      const executed = [step];
      const reportTarget = existsSync(userDataRoot)
        ? uninstallReportPath(userDataRoot)
        : await fallbackUninstallReportPath(options.reportFallbackDir);
      let reportPath: string | undefined;
      try {
        reportPath = await writeUninstallReport({
          reportPath: reportTarget,
          mode,
          steps: executed,
        });
      } catch {
        reportPath = undefined;
      }
      return {
        dryRun: false,
        refused: false,
        mode,
        failed: true,
        ...(reportPath === undefined ? {} : { reportPath }),
        steps: executed,
      };
    }
    throw cause;
  }

  const { steps, contributionBindings, resourceCleanup, protection, privateRuntimeResolution } = planBuild;
  const shellProfiles = uninstallShellProfiles(options);
  const recordFile = paths.installRecordFile;
  const runtimeStorage = join(paths.runtimeDir, "storage");
  const executed: UninstallStepResult[] = [];
  let machineResult: PurgeEngineResult | undefined;
  let protectionState = protection?.state;
  let unresolvedContainment: UninstallProtectedPathError | undefined;
  // A skipped volume sweep cannot verify ownership. Keep the whole storage tree.
  let keptStorage: ResolvedProtectedPath | undefined;
  const lockHoles = [execution.lock?.sentinel, execution.fallbackSentinel].flatMap((path) =>
    path === undefined ? [] : [literalHole(path)],
  );
  const binaryStep = steps.find((step) => step.id === "installed-binary");
  const recordStep = steps.find((step) => step.id === "install-record");
  const installDirectory =
    binaryStep === undefined || binaryStep.target === recordFile ? undefined : dirname(binaryStep.target);
  const pendingInstallHoles =
    recordStep?.status !== "owned"
      ? []
      : [
          literalHole(recordFile),
          ...(installDirectory === undefined || binaryStep === undefined
            ? []
            : [literalHole(binaryStep.target), literalHole(installWorkspace(binaryStep.target))]),
        ];
  const foreignInstallHoles = (target: string): readonly ResolvedProtectedPath[] => {
    if (mode !== "purge") return [];
    const bin = canonicalRoot(paths.binDir);
    const managed = new Set([
      ...[...MANAGED_BIN_ENTRY_NAMES].map((name) => join(bin, name)),
      ...[paths.configFile, paths.globalConfigFile, paths.pluginTrustFile, paths.userIncludesDir].map(
        (path) => literalHole(path).canonical,
      ),
    ]);
    const directories = new Set([paths.binDir]);
    if (installDirectory !== undefined) {
      directories.add(installDirectory);
      const canonical = canonicalRoot(installDirectory);
      for (const step of steps) {
        if (!step.destructive) continue;
        const path = canonicalRoot(step.target);
        if (dirname(path) === canonical) managed.add(path);
      }
      if (dirname(canonicalRoot(recordFile)) !== canonical) {
        managed.add(canonicalRoot(dirname(recordFile)));
      }
      for (const hole of lockHoles) managed.add(hole.canonical);
      for (const hole of pendingInstallHoles) managed.add(hole.canonical);
    }
    return [...directories].flatMap((directory) => {
      const canonical = canonicalRoot(directory);
      return isPathWithin(target, canonical) || isPathWithin(canonical, target)
        ? overlappingHoles(target, foreignBinEntries(directory, managed))
        : [];
    });
  };
  let dataRootCleared = false;
  const purgedRoots = new Set<string>();
  const refreshProtection = async (): Promise<PurgeProtection | undefined> => {
    if (protection === undefined) return undefined;
    protectionState = await protection.read();
    return protectionState;
  };
  const holesFor = (holes: readonly ResolvedProtectedPath[]): readonly ResolvedProtectedPath[] => [
    ...holes,
    ...pendingInstallHoles,
    ...(keptStorage === undefined ? [] : [keptStorage]),
    ...lockHoles,
  ];
  const removeTree = async (target: string): Promise<readonly string[]> => {
    if (unresolvedContainment !== undefined) throw unresolvedContainment;
    const state = await refreshProtection();
    if (state?._tag === "blocked") throw state.error;
    const canonical = canonicalRoot(target);
    const holdsDataRoot = isPathWithin(canonical, canonicalRoot(userDataRoot));
    const foreign = foreignInstallHoles(canonical);
    if (state?._tag === "open" || overlappingHoles(canonical, holesFor(foreign)).length > 0) {
      const retained = await removeExcept(target, holesFor([...(state?.holes ?? []), ...foreign]));
      const remaining = retained.filter(
        (path) => ![...lockHoles, ...pendingInstallHoles].some((hole) => hole.path === path),
      );
      if (holdsDataRoot) purgedRoots.add(canonical);
      if (target === userDataRoot) dataRootCleared = remaining.length === 0;
      return remaining;
    }
    await (options.remove ?? defaultRemove)(target);
    return [];
  };
  const removalDetail = (step: UninstallPlanStep, retained: readonly string[]): UninstallStepResult => ({
    ...step,
    status: step.status === "manual" ? "manual" : "owned",
    outcome: "completed",
    ...(retained.length === 0 ? {} : { detail: keptDetail(retained) }),
  });
  const protectedFailure = (
    step: UninstallPlanStep,
    cause: UninstallProtectedPathError,
  ): UninstallStepResult => ({
    ...step,
    status: step.status === "skipped" ? "manual" : step.status,
    detail: refusalDetail(cause),
    outcome: "failed",
    error: cause.message,
  });
  let blockUserDataRoot = false;
  const shellResolved = () => {
    const shell = executed.find((step) => step.id === "shell-entries");
    return (
      shell?.outcome === "completed" ||
      shell?.outcome === "skipped" ||
      (shell?.outcome === "manual" && (mode === "keep-data" || platform === "win32"))
    );
  };
  // Roots may be one directory (macOS keeps config and data together) or nest
  // through overrides. A step whose target holds the data root must not bypass
  // the data root's guards, so it waits at its place for that root's fate.
  const dataRoot = canonicalRoot(userDataRoot);
  const heldByDataRoot: {
    readonly index: number;
    readonly step: Extract<UninstallPlanStep, { readonly status: "owned" }>;
  }[] = [];

  const runNonFileStep = async (step: UninstallPlanStep): Promise<"continue" | "break" | undefined> => {
    const contribution = contributionBindings.get(step.id);
    if (contribution !== undefined) {
      // Contributed steps never fall through to generic remove(step.target), and
      // only owned ones reach the maintainer's execute.
      if (step.status !== "owned") {
        executed.push(skippedStepResult(step));
        return "continue";
      }
      try {
        const change = contribution.localStep.change;
        const run =
          change === undefined
            ? undefined
            : hostChangeStepRunner(change, {
                ...(elevateEffect === undefined ? {} : { elevate: elevateEffect }),
                ...(execution.runner === undefined ? {} : { runner: execution.runner }),
                redact: (text) => undoRedactor.redactString(text),
              });
        const result = await Effect.runPromise(
          executeHostUninstallContribution(contribution, {
            platform,
            userDataRoot,
            ...(run === undefined ? {} : { run }),
            ...(execution.receiptStore === undefined ? {} : { receipts: execution.receiptStore }),
          }),
        );
        if (contributionBlocksUserDataRoot(step.status, result.outcome)) {
          blockUserDataRoot = true;
        }
        executed.push({
          ...step,
          ...result,
          detail: result.detail ?? step.detail,
        });
      } catch (cause) {
        blockUserDataRoot = true;
        executed.push({ ...step, outcome: "failed", error: causeMessage(cause) });
      }
      return "continue";
    }
    if (step.id === "running-apps") {
      // This step's target is a description, never a filesystem path; it must
      // not fall through to remove(step.target).
      if (step.status === "user-owned") {
        // Discovery failed or unavailable - fail closed
        executed.push({
          ...step,
          outcome: "failed",
          error: step.detail ?? "Cannot verify running apps; uninstall cannot proceed safely.",
        });
        // Abort immediately: do not process any remaining destructive steps
        return "break";
      }
      if (step.status !== "owned") {
        executed.push(skippedStepResult(step));
        return "continue";
      }
      // Discovery succeeded: re-list for a fresh snapshot, then sweep leftover
      // Lando containers, networks, and volumes even when no app is running.
      try {
        // A provider volume sweep deletes directories inside managed storage and cannot keep a hole.
        const state = await refreshProtection();
        if (state?._tag === "blocked") {
          unresolvedContainment = state.error;
          executed.push(protectedFailure(step, state.error));
          return "continue";
        }
        if (state?._tag === "open") {
          const canonical = await canonicalPurgeTarget(runtimeStorage);
          const kept =
            canonical === undefined
              ? []
              : overlappingHoles(
                  canonical,
                  holesFor([...state.holes, ...foreignInstallHoles(canonical)]),
                ).map((hole) => hole.path);
          if (canonical !== undefined && kept.length > 0) {
            keptStorage = { path: runtimeStorage, canonical };
            executed.push({
              ...step,
              outcome: "completed",
              detail: skippedSweepDetail(kept),
            });
            return "continue";
          }
        }
        const detail =
          resourceCleanup === undefined
            ? await options.cleanupDiscoveredApps?.(
                options.listDiscoveredApps === undefined
                  ? []
                  : await options.listDiscoveredApps(userDataRoot, userCacheRoot),
                userCacheRoot,
              )
            : await resourceCleanup.cleanup();
        executed.push({ ...step, outcome: "completed", detail: detail || step.detail });
      } catch (cause) {
        if (cause instanceof UninstallProtectedPathError) unresolvedContainment = cause;
        executed.push(
          cause instanceof UninstallProtectedPathError
            ? protectedFailure(step, cause)
            : { ...step, outcome: "failed", error: failureText(cause) },
        );
        // If cleanup fails, abort to prevent orphaning resources
        return "break";
      }
      return "continue";
    }
    if (step.id === "host-proxy-sessions" && step.status === "owned") {
      try {
        const retained: string[] = [];
        await options.teardownHostProxySessions(
          userDataRoot,
          mode !== "purge"
            ? undefined
            : async (dir) => {
                retained.push(...(await removeTree(dir)));
              },
        );
        executed.push(removalDetail(step, [...new Set(retained)]));
      } catch (cause) {
        if (cause instanceof UninstallProtectedPathError) unresolvedContainment = cause;
        executed.push(
          cause instanceof UninstallProtectedPathError
            ? protectedFailure(step, cause)
            : { ...step, outcome: "failed", error: causeMessage(cause) },
        );
      }
      return "continue";
    }
    if (step.id === GIT_IGNORE_STEP) {
      executed.push(
        mode === "purge" && step.status === "owned"
          ? await Effect.runPromise(
              removeGitIgnoreBlock({ env: options.env ?? process.env, userDataRoot }, step),
            )
          : skippedStepResult(step),
      );
      return "continue";
    }
    if (step.id === "shell-entries") {
      // keep-data leaves every block. Purge still strips readable profiles when
      // one sibling is unreadable; that sibling stays manual and holds the record.
      if (step.status !== "owned" && !(mode === "purge" && step.status === "manual")) {
        executed.push(skippedStepResult(step));
        return "continue";
      }
      try {
        let unresolved = false;
        for (const profile of shellProfiles) {
          if (!exists(profile)) continue;
          const content = tryReadText(profile, readText);
          if (content === undefined) {
            unresolved = true;
            continue;
          }
          const {
            content: rewritten,
            stripped,
            manual,
          } = inspectShellenvBlocks(content, ownsShellenvRoot(userDataRoot));
          unresolved ||= manual;
          if (stripped) await writeText(profile, rewritten);
        }
        executed.push(unresolved ? { ...step, outcome: "manual" } : { ...step, outcome: "completed" });
      } catch (cause) {
        const error = causeMessage(cause);
        executed.push({ ...step, outcome: "failed", error });
      }
      return "continue";
    }
    return undefined;
  };

  const runRemovalStep = async (step: UninstallPlanStep): Promise<"break" | undefined> => {
    const targets = protection?.targets.get(step.id);
    if (targets !== undefined && step.status === "owned") {
      const state = await refreshProtection();
      if (state?._tag === "blocked") {
        executed.push(protectedFailure(step, state.error));
        return;
      }
    }
    if (!step.destructive || step.status !== "owned") {
      const purgeTargets = protection?.targets.get(step.id);
      if (purgeTargets !== undefined && step.status === "skipped" && unresolvedContainment === undefined) {
        try {
          const state = await refreshProtection();
          if (state?._tag === "blocked") {
            unresolvedContainment = state.error;
            executed.push(protectedFailure(step, state.error));
            return;
          }
          if (state?._tag === "open") {
            for (const target of purgeTargets) await canonicalPurgeTarget(target);
          }
        } catch (cause) {
          if (!(cause instanceof UninstallProtectedPathError)) throw cause;
          unresolvedContainment = cause;
          executed.push(protectedFailure(step, cause));
          return;
        }
      }
      executed.push(skippedStepResult(step));
      return;
    }
    if (step.id !== "user-data-root" && isPathWithin(canonicalRoot(step.target), dataRoot)) {
      heldByDataRoot.push({ index: executed.length, step });
      executed.push({ ...step, outcome: "manual" });
      return;
    }
    try {
      if (step.id === "user-data-root" && blockUserDataRoot) {
        // Owned contribution failure or ownership loss keeps the data root so the
        // uninstall report and residual evidence remain for resume. outcome failed
        // so the overall result writes a report and failed is true.
        executed.push({
          ...step,
          outcome: "failed",
          detail:
            "Preserve the data root because a host-maintainer contribution or a recorded host-change undo failed or lost ownership; inspect the uninstall report and rerun after fixing the failure.",
          error:
            "A host-maintainer contribution or host-change undo did not complete; data root preserved for inspection and resume.",
        });
        return;
      }
      if (step.id === "user-data-root" && recordStep?.status === "owned" && !shellResolved()) {
        executed.push({
          ...step,
          outcome: "manual",
          detail: "Preserve the data root until shell cleanup is resolved.",
        });
        return;
      }
      if (step.id === "runtime-service") {
        if (mode === "purge" && process.platform === "linux") {
          const placement = await inspectUninstallStorage({ runtimeDir: paths.runtimeDir, userDataRoot });
          if (placement instanceof UninstallRelocatedStorageError) throw placement;
        }
        await stopHostProcesses();
        await terminateRuntimeBinProcesses(step.target);
      }
      if (step.id === "mutagen-binary") await stopHostProcesses();
      if (step.id === "managed-provider-machines") {
        // The target is a machine NAME, not a filesystem path: tear it down via the
        // provider-machine seam and never fall through to remove(step.target).
        try {
          const { removed, name } = await teardownProviderMachines(userDataRoot);
          machineResult = {
            action: removed ? "removed-with-machine" : "none",
            removed: removed ? [`machine ${name ?? "lando"}`] : [],
            retained: [],
            failed: [],
          };
        } catch (cause) {
          machineResult = {
            action: "failed",
            attempted: "machine-removal",
            error: causeMessage(cause),
          };
          throw cause;
        }
        executed.push({ ...step, outcome: "completed" });
        return;
      }
      let retained: readonly string[] = [];
      if (step.id === "runtime-service") {
        const runtimeRetained = await removeUninstallRuntime({
          target: step.target,
          options,
          exists,
          refreshProtection,
          privateRuntimeResolution,
          holesFor: (holes) => holesFor([...holes, ...foreignInstallHoles(canonicalRoot(step.target))]),
        });
        if (runtimeRetained !== undefined) {
          executed.push(removalDetail(step, [...new Set(runtimeRetained)]));
          return;
        }
      } else {
        retained = await removeTree(step.target);
      }
      executed.push(removalDetail(step, retained));
    } catch (cause) {
      if (cause instanceof UninstallProtectedPathError) {
        unresolvedContainment = cause;
        executed.push(protectedFailure(step, cause));
        return;
      }
      const error =
        cause instanceof UninstallRuntimeDirError
          ? formatUninstallRuntimeDirStepError(cause)
          : cause instanceof UninstallRelocatedStorageError
            ? relocatedStorageRefusalDetail(cause)
            : step.id === "mutagen-binary" && (isErrnoCode(cause, "EBUSY") || isErrnoCode(cause, "EPERM"))
              ? `Another process is using ${step.target}. End it, then run \`lando uninstall --purge\` again.`
              : cause instanceof Error
                ? cause.message
                : String(cause);
      executed.push({ ...step, outcome: "failed", error });
      // The user has to run uninstall again after these, so Lando and its install record must survive.
      if (["managed-provider-machines", "runtime-service", "mutagen-binary"].includes(step.id))
        return "break";
    }
  };

  const removeDeferredRoots = async (): Promise<void> => {
    for (const { index, step } of heldByDataRoot) {
      execution.signal.throwIfAborted();
      try {
        if (!purgedRoots.has(dataRoot) && !dataRootCleared && existsSync(userDataRoot)) {
          executed[index] = {
            ...step,
            outcome: "manual",
            detail: `Preserve the ${step.label} because it holds the user data root, which this uninstall kept.`,
          };
          continue;
        }
        const retained = await removeTree(step.target);
        executed[index] =
          retained.length === 0 ? { ...step, outcome: "completed" } : removalDetail(step, retained);
      } catch (cause) {
        executed[index] =
          cause instanceof UninstallProtectedPathError
            ? protectedFailure(step, cause)
            : { ...step, outcome: "failed", error: causeMessage(cause) };
      }
    }
  };

  for (const step of steps) {
    execution.signal.throwIfAborted();
    if (step === binaryStep || step === recordStep) continue;
    const nonFile = await runNonFileStep(step);
    if (nonFile === "break") break;
    if (nonFile === undefined && (await runRemovalStep(step)) === "break") break;
  }
  execution.signal.throwIfAborted();
  await removeDeferredRoots();

  if (binaryStep !== undefined && recordStep !== undefined) {
    const state = await refreshProtection();
    const installProtected =
      state?._tag === "blocked" ||
      (state?._tag === "open" &&
        pendingInstallHoles.some((hole) => overlappingHoles(hole.canonical, state.holes).length > 0));
    const retire =
      shellResolved() &&
      !blockUserDataRoot &&
      unresolvedContainment === undefined &&
      !installProtected &&
      !executed.some((step) => step.outcome === "failed");
    execution.signal.throwIfAborted();
    executed.push(
      ...(recordStep.status !== "owned"
        ? [skippedStepResult(binaryStep), skippedStepResult(recordStep)]
        : retire
          ? await retireInstalledFiles({
              binaryStep,
              recordStep,
              platform,
              removeFile: removeInstallFile,
              signal: execution.signal,
            })
          : [binaryStep, recordStep].map(
              (step): UninstallStepResult =>
                step.status === "skipped"
                  ? skippedStepResult(step)
                  : {
                      ...step,
                      outcome: "manual",
                      detail:
                        unresolvedContainment === undefined && !installProtected
                          ? "Preserve the installation until earlier cleanup is resolved."
                          : RETAIN_INSTALL_DETAIL,
                    },
            )),
    );
  }

  // Recursive cleanup is over. Only prune empty directories left by the retirement holes.
  execution.signal.throwIfAborted();
  if (purgedRoots.size > 0 && protection !== undefined) {
    const state = await refreshProtection();
    const index = executed.findIndex((step) => step.id === "user-data-root" && step.outcome === "completed");
    const step = executed[index];
    if (step?.outcome === "completed" && state?._tag === "open") {
      const retained = overlappingHoles(dataRoot, state.holes);
      if (retained.length > 0)
        executed[index] = { ...step, detail: keptDetail(retained.map((hole) => hole.path)) };
    }
  }
  for (const hole of pendingInstallHoles) {
    for (let dir = dirname(hole.path); dir !== dirname(dir) && dir !== userDataRoot; dir = dirname(dir)) {
      if (![...purgedRoots].some((root) => isPathWithin(root, canonicalRoot(dir)))) break;
      execution.signal.throwIfAborted();
      try {
        await rmdir(dir);
      } catch {
        // A foreign entry or a new opener can keep the directory; never recurse here.
        break;
      }
    }
  }
  if (purgedRoots.size > 0) {
    const outermost = [...purgedRoots].find((root) =>
      [...purgedRoots].every((other) => isPathWithin(root, other)),
    );
    execution.lock?.retireDataRoot(outermost ?? null);
  }

  const failed = executed.some((step) => step.outcome === "failed");
  const engines = (resourceCleanup?.engines?.() ?? []).map((engine) =>
    machineResult !== undefined &&
    engine.scope === "private-storage" &&
    engine.placement === "created-machine"
      ? { ...engine, result: machineResult }
      : engine,
  );
  // Only resolve (and possibly mkdtemp) a report location when there is actually a
  // failure report to write; a clean run must never allocate a fallback temp dir.
  // Writing the report is best-effort: if it throws (e.g. the fallback dir itself is
  // unwritable) the uninstall result still reports the real step outcomes instead of
  // rejecting the whole promise.
  let reportPath: string | undefined;
  if (failed) {
    const reportTarget =
      !dataRootCleared && existsSync(userDataRoot)
        ? uninstallReportPath(userDataRoot)
        : await fallbackUninstallReportPath(options.reportFallbackDir);
    try {
      reportPath = await writeUninstallReport({
        reportPath: reportTarget,
        mode,
        steps: executed,
        engines,
      });
    } catch {
      reportPath = undefined;
    }
  }
  const forgottenEngines = resourceCleanup?.forgotten?.() ?? [];
  return {
    dryRun: false,
    refused: false,
    mode,
    failed,
    ...(reportPath === undefined ? {} : { reportPath }),
    steps: executed,
    ...(engines.length === 0 ? {} : { engines: [...engines] }),
    ...(forgottenEngines.length === 0 ? {} : { forgottenEngines: [...forgottenEngines] }),
  };
};
