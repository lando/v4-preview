import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveManagedRuntimeTeardown } from "@lando/container-runtime/podman/managed-runtime-dir";
import { isPathWithin, normalizeHostPlatform } from "@lando/paths";
import { UninstallRelocatedStorageError } from "@lando/sdk/errors";
import type { HostChangeReceipt } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Option, Result } from "effect";
import { inspectUninstallStorage, relocatedStorageRefusalDetail } from "../install/relocated-storage-refusal";
import type { HostMaintenanceRegistryShape } from "../runtime/host-maintenance";
import { classifyManagedProviderMachine } from "../runtime/managed-provider-machine";
import { inspectGitGlobalIgnore } from "../services/git-global-ignore.ts";
import { CORE_VERSION } from "../version.ts";
import type {
  PreparedUninstallCleanup,
  UninstallMode,
  UninstallOptions,
  UninstallPlanStep,
} from "./uninstall";
import { type UninstallMaintenanceInput, planHostUninstallContributions } from "./uninstall-contributions";
import { occupiedFallbackConfig } from "./uninstall-fallback";
import { gitIgnoreUninstallStep } from "./uninstall-git-ignore.ts";
import {
  type UnreadableReceipts,
  planUnlistedReceiptSteps,
  unreadableReceiptsStep,
} from "./uninstall-host-changes.ts";
import {
  type LocatedUninstall,
  canonicalRoot,
  defaultReadText,
  runtimeBaseSeams,
  uninstallPaths,
  uninstallShellProfiles,
} from "./uninstall-input";
import { builtInUninstallSteps } from "./uninstall-plan-order";
import {
  type UninstallPlanBuild,
  inspectPlanProtection,
  presentUninstallPlan,
} from "./uninstall-plan-protection";
import {
  buildRunningAppsStep,
  installedBinaryStep,
  shellEntriesStep,
  stepWithMode,
} from "./uninstall-plan-steps";
import { makePurgePathGuard } from "./uninstall-protected-paths.ts";

export const buildUninstallPlan = async (
  options: UninstallOptions = {},
  mode?: UninstallMode,
  platform: ReturnType<typeof normalizeHostPlatform> = normalizeHostPlatform(),
  hostMaintenanceRegistry: Option.Option<HostMaintenanceRegistryShape> = Option.none(),
  receipts: ReadonlyArray<HostChangeReceipt> = [],
  unreadableReceipts?: UnreadableReceipts,
): Promise<ReadonlyArray<UninstallPlanStep>> => {
  const paths = uninstallPaths(options);
  const privateFileAccess = await Effect.runPromise(
    PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  const state = {
    paths,
    privateFileAccess,
    stateStore: makeStateStore({ roots: paths.roots, privateFileAccess, writer: CORE_VERSION }),
  };
  const built = await buildUninstallPlanWithContributions(
    { ...options, paths },
    mode,
    { platform, receipts, state },
    hostMaintenanceRegistry,
    unreadableReceipts,
  );
  return presentUninstallPlan(built);
};

export const buildUninstallPlanWithContributions = async (
  options: LocatedUninstall,
  mode: UninstallMode | undefined,
  maintenance: UninstallMaintenanceInput,
  hostMaintenanceRegistry: Option.Option<HostMaintenanceRegistryShape>,
  unreadableReceipts?: UnreadableReceipts,
): Promise<UninstallPlanBuild> => {
  const { platform, receipts } = maintenance;
  const { paths } = options;
  const { userDataRoot, userCacheRoot, userConfRoot } = paths.roots;
  const exists = options.exists ?? existsSync;
  const machineClassification =
    options.readManagedProviderMachine?.(userDataRoot) ??
    classifyManagedProviderMachine(userDataRoot, undefined, platform);
  const binaryStep = installedBinaryStep(paths.installRecordFile);
  const runtimeDir = paths.runtimeDir;
  const readText = options.readText ?? defaultReadText;
  const shellSteps = uninstallShellProfiles(options).map((path) =>
    shellEntriesStep(path, exists, readText, { mode, userDataRoot }),
  );
  const shellStep: UninstallPlanStep = {
    id: "shell-entries",
    label: "shell entries",
    destructive: false,
    target: shellSteps.map((step) => step.target).join(", "),
    status: shellSteps.some((step) => step.status === "manual")
      ? "manual"
      : shellSteps.some((step) => step.status === "owned")
        ? "owned"
        : shellSteps.some((step) => step.status === "user-owned")
          ? "user-owned"
          : "skipped",
    detail: shellSteps.map((step) => step.detail).join(" "),
  };
  const gitIgnore = await Effect.runPromise(
    inspectGitGlobalIgnore({ env: options.env ?? process.env, userDataRoot }),
  );
  const gitStep = gitIgnoreUninstallStep(gitIgnore, mode);
  const gitIgnorePath = gitIgnore.discoveredPath;
  const nestedIgnore =
    typeof gitIgnorePath === "string" &&
    [userDataRoot, userCacheRoot, userConfRoot].some(
      (root) =>
        isPathWithin(root, gitIgnorePath) || isPathWithin(canonicalRoot(root), canonicalRoot(gitIgnorePath)),
    );
  const gitProtection =
    gitIgnorePath === undefined
      ? { kind: "unknown" as const, path: userConfRoot }
      : nestedIgnore && typeof gitIgnorePath === "string"
        ? { kind: "file" as const, path: gitIgnorePath }
        : undefined;
  const fallbackConfig = mode === "purge" ? occupiedFallbackConfig(options) : undefined;
  const checkProtectedPaths =
    mode === "purge"
      ? makePurgePathGuard(Option.getOrUndefined(hostMaintenanceRegistry), maintenance, {
          gitProtection,
          preservedPaths: fallbackConfig?.paths ?? [],
        })
      : undefined;
  const recursiveTargets = new Map<string, readonly string[]>();
  const removalStep = (step: UninstallPlanStep, additionalTarget?: string): UninstallPlanStep => {
    if (step.id === "user-conf-root" && fallbackConfig !== undefined)
      return { ...step, status: "manual", destructive: false, detail: fallbackConfig.detail };
    if (
      step.status === "owned" &&
      (fallbackConfig?.blocksOuterRemoval(step.target) ||
        (additionalTarget !== undefined && fallbackConfig?.blocksOuterRemoval(additionalTarget)))
    )
      return {
        ...step,
        status: "manual",
        destructive: false,
        detail: "Keep this folder because it overlaps another Lando installation's data.",
      };
    recursiveTargets.set(
      step.id,
      additionalTarget === undefined ? [step.target] : [step.target, additionalTarget],
    );
    return step;
  };
  const placement =
    mode === "purge" && process.platform === "linux"
      ? await inspectUninstallStorage({ runtimeDir, userDataRoot })
      : undefined;
  const relocated = placement instanceof UninstallRelocatedStorageError ? placement : undefined;
  const privateRuntimeResolution =
    relocated === undefined &&
    checkProtectedPaths !== undefined &&
    process.platform === "linux" &&
    exists(runtimeDir)
      ? await Effect.runPromise(resolveManagedRuntimeTeardown(runtimeDir, runtimeBaseSeams(options)))
      : undefined;
  const privateRuntimeTarget =
    privateRuntimeResolution !== undefined && options.remove === undefined
      ? privateRuntimeResolution.privateRuntimeDir
      : undefined;

  // keep-data never touches app state, so skip container-runtime discovery
  // entirely; stepWithMode marks the step as preserved.
  let resourceCleanup: PreparedUninstallCleanup | undefined;
  const prepare = options.prepareResourceCleanup;
  const reportApps =
    prepare === undefined
      ? options.listDiscoveredApps
      : async (data: string, cache: string) => {
          resourceCleanup = await prepare(
            data,
            cache,
            options.forgetEngines === undefined ? undefined : [...options.forgetEngines],
          );
          return resourceCleanup.apps;
        };
  const runningAppsStep: UninstallPlanStep =
    relocated !== undefined
      ? {
          id: "running-apps",
          label: "running Lando apps and provider resources",
          target: "Lando apps",
          destructive: true,
          status: "manual",
          detail: relocatedStorageRefusalDetail(relocated),
        }
      : await buildRunningAppsStep(
          userDataRoot,
          userCacheRoot,
          mode === "keep-data" ? undefined : reportApps,
        ).then((discoveredStep) =>
          resourceCleanup === undefined
            ? discoveredStep
            : { ...discoveredStep, detail: resourceCleanup.detail },
        );

  const steps = builtInUninstallSteps({
    paths,
    mode,
    platform,
    exists,
    machineClassification,
    runningAppsStep,
    binaryStep,
    shellStep,
    gitStep,
    privateRuntimeTarget,
    removalStep,
  });
  if (platform === "win32") {
    const { windowsSelfUninstallLeftovers } = await import("../install/windows-self-uninstall");
    const directories = new Set([paths.binDir]);
    if (binaryStep.target !== paths.installRecordFile) directories.add(dirname(binaryStep.target));
    if (Bun.isStandaloneExecutable) directories.add(dirname(process.execPath));
    const leftovers = [...directories].flatMap(windowsSelfUninstallLeftovers);
    if (leftovers.length > 0) {
      steps.unshift({
        id: "windows-self-uninstall-leftovers",
        label: "possible Windows self-uninstall leftovers",
        target: leftovers.join(", "),
        destructive: false,
        status: "manual",
        detail:
          "Check these files from a possible earlier self-uninstall. Lando does not delete them by name.",
      });
    }
  }

  const contributionPlan = await Effect.runPromise(
    Effect.result(
      planHostUninstallContributions(Option.getOrUndefined(hostMaintenanceRegistry), {
        ...maintenance,
        ...(mode === undefined ? {} : { mode }),
        undo: options.undo ?? [],
      }),
    ),
  );
  if (Result.isFailure(contributionPlan)) {
    throw contributionPlan.failure;
  }
  const { steps: contributedSteps, bindings } = contributionPlan.success;
  const receiptSteps = [
    ...planUnlistedReceiptSteps(receipts, {
      mode,
      listed: new Set(contributedSteps.map(({ id }) => id)),
    }),
    ...(unreadableReceipts === undefined ? [] : [unreadableReceiptsStep(unreadableReceipts)]),
  ];

  // Host maintainers undo recorded host changes after the runtime stops (lingering must outlive
  // it) and before the data root that holds their receipts goes.
  const globalStateIndex = steps.findIndex((step) => step.id === "global-app-state");
  const insertAt = globalStateIndex === -1 ? steps.length : globalStateIndex;
  const merged = [
    ...steps.slice(0, insertAt),
    ...contributedSteps,
    ...receiptSteps,
    ...steps.slice(insertAt),
  ];
  const withMode = mode === undefined ? merged : merged.map((step) => stepWithMode(step, mode));
  const protection = await inspectPlanProtection({
    read: checkProtectedPaths,
    targets: recursiveTargets,
    storage: join(paths.runtimeDir, "storage"),
  });
  return {
    steps: withMode,
    contributionBindings: bindings,
    ...(resourceCleanup === undefined ? {} : { resourceCleanup }),
    ...(privateRuntimeResolution === undefined ? {} : { privateRuntimeResolution }),
    ...(protection === undefined ? {} : { protection }),
  };
};
