import { join } from "node:path";
import { type LandoPaths, isPathWithin, type normalizeHostPlatform } from "@lando/paths";
import { Result } from "effect";
import { inspectOwnedExecutable } from "../install/owned-executable";
import type { ManagedProviderMachineClassification } from "../runtime/managed-provider-machine";
import type { UninstallMode, UninstallPlanStep } from "./uninstall";
import { canonicalRoot } from "./uninstall-input";
import { linkedPathStatus, managedProviderMachineStep, pathStatus } from "./uninstall-plan-steps";

export const builtInUninstallSteps = (input: {
  readonly paths: LandoPaths;
  readonly mode: UninstallMode | undefined;
  readonly platform: ReturnType<typeof normalizeHostPlatform>;
  readonly exists: (path: string) => boolean;
  readonly machineClassification: ManagedProviderMachineClassification;
  readonly runningAppsStep: UninstallPlanStep;
  readonly binaryStep: UninstallPlanStep;
  readonly shellStep: UninstallPlanStep;
  readonly gitStep: UninstallPlanStep;
  readonly privateRuntimeTarget: string | undefined;
  readonly removalStep: (step: UninstallPlanStep, additionalTarget?: string) => UninstallPlanStep;
}): UninstallPlanStep[] => {
  const {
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
  } = input;
  const { userDataRoot, userCacheRoot, userConfRoot } = paths.roots;
  const runtimeDir = paths.runtimeDir;
  const managedProviderRuntime = join(userDataRoot, "providers", "provider-lando");
  const hostProxySessions = paths.hostProxyRunRoot;
  const mutagenBinary = join(paths.binDir, paths.platform === "win32" ? "mutagen.exe" : "mutagen");
  const mutagenAgents = join(paths.binDir, "mutagen-agents");
  const globalAppState = paths.globalAppRoot;
  const configStep = removalStep({
    id: "user-conf-root",
    label: "user config root",
    target: userConfRoot,
    destructive: true,
    status: pathStatus(userConfRoot, exists),
    detail: "Remove Lando user config directory.",
  });
  const configRoot = canonicalRoot(userConfRoot);
  const dataRoot = canonicalRoot(userDataRoot);
  const configLast =
    mode === "purge" && !isPathWithin(configRoot, dataRoot) && !isPathWithin(dataRoot, configRoot);
  return [
    runningAppsStep,
    managedProviderMachineStep(machineClassification),
    ...(platform === "win32" && machineClassification.ownership !== "absent"
      ? [
          {
            id: "podman-network-definitions",
            label: "Windows Podman network definitions",
            target: "Windows Podman network config",
            destructive: false,
            status: "manual" as const,
            detail:
              "Podman stores network definitions outside its WSL machine. Unlabeled definitions can survive VM removal; review residual Lando networks manually and leave entries with uncertain ownership in place.",
          },
        ]
      : []),
    removalStep(
      {
        id: "runtime-service",
        label: "managed runtime service",
        target: runtimeDir,
        destructive: true,
        status: linkedPathStatus(runtimeDir, exists),
        detail:
          "Terminate the Lando-managed runtime service and remove its socket, PID, and runtime directory.",
      },
      privateRuntimeTarget,
    ),
    removalStep({
      id: "managed-provider-runtime",
      label: "managed provider runtime",
      target: managedProviderRuntime,
      destructive: true,
      status: pathStatus(managedProviderRuntime, exists),
      detail: "Remove Lando-managed runtime bundles when present.",
    }),
    removalStep({
      id: "mutagen-binary",
      label: "Mutagen binary",
      target: mutagenBinary,
      destructive: true,
      status: pathStatus(mutagenBinary, exists),
      detail: "Remove the Lando-downloaded Mutagen host CLI when present.",
    }),
    removalStep({
      id: "mutagen-agents",
      label: "Mutagen agents",
      target: mutagenAgents,
      destructive: true,
      status: pathStatus(mutagenAgents, exists),
      detail: "Remove Lando-downloaded per-platform Mutagen agents when present.",
    }),
    removalStep({
      id: "global-app-state",
      label: "global app state",
      target: globalAppState,
      destructive: true,
      status: pathStatus(globalAppState, exists),
      detail: "Remove generated global app state when present.",
    }),
    removalStep({
      id: "caches",
      label: "caches",
      target: userCacheRoot,
      destructive: true,
      status: pathStatus(userCacheRoot, exists),
      detail: "Remove Lando cache data.",
    }),
    removalStep({
      id: "host-proxy-sessions",
      label: "host-proxy sessions",
      target: hostProxySessions,
      destructive: false,
      status: pathStatus(hostProxySessions, exists),
      detail: "Terminate owned host-proxy workers and remove only app-scoped host-proxy sockets and shims.",
    }),
    platform === "win32"
      ? {
          ...shellStep,
          target: "PowerShell profiles",
          status: "manual",
          detail:
            "Windows setup does not edit PowerShell profiles. Review any Lando shellenv lines you added manually.",
        }
      : shellStep,
    gitStep,
    ...(configLast ? [] : [configStep]),
    removalStep({
      id: "user-data-root",
      label: "user data root",
      target: userDataRoot,
      destructive: true,
      status: pathStatus(userDataRoot, exists),
      detail: "Remove Lando user data only after reviewing app and global state ownership.",
    }),
    removalStep({
      id: "user-cache-root",
      label: "user cache root",
      target: userCacheRoot,
      destructive: true,
      status: pathStatus(userCacheRoot, exists),
      detail: "Remove Lando cache root.",
    }),
    binaryStep,
    {
      id: "install-record",
      label: "install record",
      target: paths.installRecordFile,
      destructive: true,
      status: Result.match(
        inspectOwnedExecutable({ recordFile: paths.installRecordFile, platform: paths.platform }),
        {
          onFailure: (error) => (error.reason === "no-record" ? ("skipped" as const) : ("owned" as const)),
          onSuccess: () => "owned" as const,
        },
      ),
      detail: "Remove the install record after executable cleanup.",
    },
    ...(configLast ? [configStep] : []),
  ];
};
