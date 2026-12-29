import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ManagedRuntimeDirSeams } from "@lando/container-runtime/podman/managed-runtime-base";
import {
  type ManagedRuntimeTeardownResolution,
  assertManagedRuntimeBaseUsable,
  resolveManagedRuntimeTeardown,
} from "@lando/container-runtime/podman/managed-runtime-dir";
import {
  type ColdConfigSnapshot,
  type LandoPaths,
  isPathWithin,
  makeLandoPaths,
  normalizeHostPlatform,
} from "@lando/paths";
import { createStandaloneRedactor } from "@lando/redaction";
import {
  type ConfigError,
  type HostChangeFailedError,
  type PrivilegeError,
  causeMessage,
  isErrnoCode,
} from "@lando/sdk/errors";
import {
  type HostChangeReceipt,
  type HostUninstallOutcomeStatus,
  type HostUninstallStepStatus,
  type PurgeEngineClaim,
  PurgeEngineClaim as PurgeEngineClaimSchema,
  type PurgeForgottenEngine,
  PurgeForgottenEngine as PurgeForgottenEngineSchema,
  UninstallPlanStep as UninstallPlanStepSchema,
  UninstallStepResult,
} from "@lando/sdk/schema";
import { HostEnvironment, PrivilegeService, ProcessRunner } from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { type Context, DateTime, Effect, Option, Result, Schema } from "effect";
import { writeFileAtomicViaRename } from "../cache/atomic";
import { configRootFailure } from "../config/roots.ts";
import { defaultShellProfilePath, inspectShellenvBlocks } from "../host/shell-profile";
import { hostChangeStepRunner } from "../host-changes/apply.ts";
import { privilegePurpose } from "../host-changes/plan.ts";
import {
  type HostChangeReceiptStore,
  hostChangeReceiptsFile,
  makeHostChangeReceiptStore,
} from "../host-changes/receipts.ts";
import {
  inspectInstallDestination,
  inspectOwnedExecutable,
  sameExecutableFile,
} from "../install/owned-executable";
import { installWorkspace, pruneInstallWorkspace } from "../install/previous-builds";
import { PurgeEngineReport, type PurgeEngineResult } from "../install/purge-engine-report";
import { decodeInstallRecord, readInstallRecord, withInstallRecordLock } from "../install/record";
import {
  UninstallRelocatedStorageError,
  inspectUninstallStorage,
  refuseRelocatedManagedStorage,
  relocatedStorageRefusalDetail,
} from "../install/relocated-storage-refusal";
import {
  type HostMaintainersTeardown,
  HostMaintenanceRegistry,
  type HostMaintenanceRegistryShape,
  notStoppedMessage,
  nothingToTearDown,
  teardownHostMaintainers,
} from "../runtime/host-maintenance";
import {
  type ManagedProviderMachineClassification,
  classifyManagedProviderMachine,
  teardownManagedProviderMachine,
} from "../runtime/managed-provider-machine";
import { inspectGitGlobalIgnore } from "../services/git-global-ignore.ts";
import { TerminableAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-protocol.ts";
import { terminateOwnedAgentRelayWorker } from "../subsystems/ssh-agent/worker-state.ts";
import { CORE_VERSION } from "../version.ts";
import {
  type ContributionBinding,
  type ElevateCapability,
  UninstallContributionConflictError,
  conflictResultStep,
  contributionBlocksUserDataRoot,
  executeHostUninstallContribution,
  planHostUninstallContributions,
} from "./uninstall-contributions";
import { GIT_IGNORE_STEP, gitIgnoreUninstallStep, removeGitIgnoreBlock } from "./uninstall-git-ignore.ts";
import {
  type UninstallUndoNeedsPurgeError,
  type UninstallUndoUnavailableError,
  type UninstallUndoUnknownError,
  type UnreadableReceipts,
  planUnlistedReceiptSteps,
  stepNeedsPrivilege,
  unreadableReceiptsStep,
  validateUndoSelection,
} from "./uninstall-host-changes.ts";
import {
  type PurgeProtection,
  type ResolvedProtectedPath,
  UninstallProtectedPathError,
  assertPurgeTreeResolvable,
  keptDetail,
  makePurgePathGuard,
  overlappingHoles,
  removeExcept,
} from "./uninstall-protected-paths.ts";
import {
  type UninstallForgetEngineNeedsPurgeError,
  type UninstallForgetEngineUnknownError,
  type UninstallUnattributableRecordsError,
  type UninstallUnverifiedEnginesError,
  validateForgetEngines,
} from "./uninstall-purge-claims.ts";
import { defaultRemoveRuntimeDir, defaultTerminateRuntimeBinProcesses } from "./uninstall-runtime-dir";
import {
  UninstallRuntimeDirError,
  formatUninstallRuntimeDirStepError,
  leftoverUninstallRuntimeDirError,
} from "./uninstall-runtime-error";

export { plural } from "../install/uninstall-cleanup-error";
export { contributedStepId } from "./uninstall-contributions";
export {
  type RemoveRuntimeDirDeps,
  chmodTreeUserWritable,
  defaultRemoveRuntimeDir,
  managedPodmanUnshareRmInvocation,
} from "./uninstall-runtime-dir";
export {
  UninstallRuntimeDirError,
  formatUninstallRuntimeDirStepError,
  leftoverUninstallRuntimeDirError,
  uninstallRuntimeDirRemediation,
} from "./uninstall-runtime-error";
export { PurgeEngineReport };

// allow: SIZE_OK — this behavior-preserving extraction keeps one uninstall operation on one engine seam.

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
  /** Recorded host changes whose `separate` undo should run; `all` names every one. */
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

const pathStatus = (path: string, exists: (path: string) => boolean): UninstallStepStatus =>
  exists(path) ? "owned" : "skipped";

/**
 * `exists()` follows links and reports ELOOP or EACCES as absent. A path `lstat` cannot read is
 * still present. ENOENT is absent unless the injected probe says otherwise.
 */
const linkedPathStatus = (path: string, exists: (path: string) => boolean): UninstallStepStatus => {
  try {
    lstatSync(path);
    return "owned";
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return exists(path) ? "owned" : "skipped";
    return "owned";
  }
};

const installedBinaryStep = (recordFile: string, destination?: string): UninstallPlanStep => {
  const ownership = inspectOwnedExecutable({
    recordFile,
    platform: normalizeHostPlatform(),
    ...(destination === undefined ? {} : { destination }),
  });
  const base = { id: "installed-binary", label: "installed binary", destructive: true };
  if (Result.isSuccess(ownership))
    return {
      ...base,
      target: ownership.success.path,
      status: "owned",
      detail: `The install record ${recordFile} proves ownership of this Lando 4 executable.`,
    };
  const error = ownership.failure;
  const target = error.destination ?? recordFile;
  const detail = `${error.reason}: ${error.message} ${error.remediation}`;
  switch (error.reason) {
    case "no-record":
      return {
        ...base,
        target,
        status: "skipped",
        detail: `${detail} No executable is owned without ${recordFile}.`,
      };
    case "record-invalid":
      return { ...base, target, status: "manual", detail: `${detail} The install record must be repaired.` };
    case "destination-unreadable":
      if (error.destination !== undefined) {
        try {
          lstatSync(error.destination);
        } catch (cause) {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
            return {
              ...base,
              target,
              status: "skipped",
              detail: `The recorded executable ${target} is already absent.`,
            };
        }
      }
      return { ...base, target, status: "user-owned", detail };
    case "foreign-basename":
    case "path-mismatch":
    case "not-regular-file":
    case "digest-mismatch":
    case "size-mismatch":
      return { ...base, target, status: "user-owned", detail };
    default: {
      const exhaustive: never = error.reason;
      return exhaustive;
    }
  }
};

type LocatedUninstall = UninstallOptions & { readonly paths: LandoPaths };

const uninstallPaths = (options: UninstallOptions, coldConfig?: ColdConfigSnapshot) =>
  makeLandoPaths({ ...options, coldConfig }, ["userDataRoot", "userCacheRoot"]);

const runtimeBaseSeams = (options: UninstallOptions): ManagedRuntimeDirSeams => ({
  ...(options.runtimeDirSeams ?? {}),
  env: options.env ?? process.env,
  providerId: "lando",
});

const uninstallShellProfiles = (options: LocatedUninstall): ReadonlyArray<string> => {
  const recordFile = options.paths.installRecordFile;
  const text = tryReadText(recordFile, defaultReadText);
  const record =
    text === undefined ? undefined : Effect.runSync(Effect.result(decodeInstallRecord(text, recordFile)));
  return [
    ...new Set([
      ...(normalizeHostPlatform() === "win32" && options.shellProfilePath === undefined
        ? []
        : [options.shellProfilePath ?? defaultShellProfilePath(process.env, options.exists ?? existsSync)]),
      ...(record !== undefined && Result.isSuccess(record)
        ? record.success.data.shellProfiles.map((profile) => profile.path)
        : []),
    ]),
  ];
};

const keepDataProtectedStepIds = new Set([
  "managed-provider-machines",
  "podman-network-definitions",
  "runtime-service",
  "managed-provider-runtime",
  "mutagen-binary",
  "mutagen-agents",
  "host-proxy-sessions",
  "global-app-state",
  "caches",
  "user-data-root",
  "user-cache-root",
  "running-apps",
  "user-conf-root",
]);

const uninstallReportPath = (userDataRoot: string): string => join(userDataRoot, "uninstall", "report.json");

const fallbackUninstallReportPath = async (reportFallbackDir?: string): Promise<string> => {
  const fallbackDir = reportFallbackDir ?? (await mkdtemp(join(tmpdir(), "lando-uninstall-")));
  return join(fallbackDir, "lando-uninstall-report.json");
};

const defaultRemove = (path: string): Promise<void> => rm(path, { recursive: true, force: true });

const defaultReadText = (path: string): string => readFileSync(path, "utf8");

const defaultWriteText = (path: string, content: string): void => {
  writeFileSync(path, content, { mode: 0o644 });
};

const canonicalRoot = (root: string): string => {
  try {
    return realpathSync(root);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return resolve(root);
  }
};

/** Whether a shellenv block's data root is `userDataRoot`, through links. */
const ownsShellenvRoot =
  (userDataRoot: string) =>
  (root: string): boolean =>
    canonicalRoot(root) === canonicalRoot(userDataRoot);

const tryReadText = (path: string, readText: (path: string) => string): string | undefined => {
  try {
    return readText(path);
  } catch {
    return undefined;
  }
};

const defaultTeardownHostProxySessions = async (
  paths: LandoPaths,
  privateFileAccess: PrivateFileAccess,
  removeDir?: (path: string) => Promise<void>,
): Promise<void> => {
  const { terminateOwnedHostProxyWorkersInRoot } = await import("../subsystems/host-proxy/worker");
  const { userDataRoot } = paths.roots;
  const removal = removeDir === undefined ? {} : { removeDir };
  await Effect.runPromise(
    terminateOwnedHostProxyWorkersInRoot(userDataRoot, { privateFileAccess, ...removal }),
  );
  if (!existsSync(paths.hostProxyRunRoot)) return;
  for (const entry of readdirSync(paths.hostProxyRunRoot, { withFileTypes: true })) {
    const kind = entry.name.endsWith("-ssh-agent")
      ? "ssh"
      : entry.name.endsWith("-gpg-agent")
        ? "gpg"
        : undefined;
    if (!entry.isDirectory() || kind === undefined) continue;
    const directory = join(paths.hostProxyRunRoot, entry.name);
    const text = tryReadText(join(directory, "worker.json"), defaultReadText);
    if (text === undefined) continue;
    const record = Schema.decodeUnknownOption(Schema.fromJsonString(TerminableAgentRelayWorkerRecord))(text);
    if (Option.isNone(record) || record.value.kind !== kind) continue;
    const app = { id: record.value.appId, root: record.value.appRoot };
    if (paths.agentRelayRunDir(kind, app.id, app.root) !== directory) continue;
    await Effect.runPromise(
      terminateOwnedAgentRelayWorker(app, {
        kind,
        paths: { userDataRoot },
        privateFileAccess,
        ...removal,
      }).pipe(
        Effect.catch((cause) =>
          cause instanceof UninstallProtectedPathError ? Effect.fail(cause) : Effect.void,
        ),
      ),
    );
  }
};

const defaultTeardownRuntimeService = (
  registry: Option.Option<HostMaintenanceRegistryShape>,
  paths: LandoPaths,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<HostMaintainersTeardown> => {
  return Option.match(registry, {
    onNone: () => Promise.resolve(nothingToTearDown),
    onSome: (service) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const privateFileAccess = yield* PrivateFileAccessService;
          return yield* teardownHostMaintainers(service, {
            paths,
            platform: paths.platform,
            privateFileAccess,
            stateStore: makeStateStore({ privateFileAccess, roots: paths.roots, writer: CORE_VERSION }),
          });
        }).pipe(Effect.provide(PrivateFileAccessService.layer), Effect.provideService(HostEnvironment, env)),
      ),
  });
};

const managedProviderMachineStep = (
  classification: ManagedProviderMachineClassification,
): UninstallPlanStep => {
  const base = { id: "managed-provider-machines", label: "managed provider machines", destructive: true };
  const machineName = classification.name ?? "lando";
  switch (classification.ownership) {
    case "owned":
      return {
        ...base,
        target: machineName,
        status: "owned",
        detail: `Remove the Lando-created managed provider machine "${machineName}".`,
      };
    case "not-owned":
      return {
        ...base,
        target: machineName,
        status: "user-owned",
        detail: `The "${machineName}" provider machine was not created by Lando; remove it manually with \`podman machine rm ${machineName}\` if you no longer need it.`,
      };
    case "ambiguous":
      return {
        ...base,
        target: "Lando-managed provider machines",
        status: "manual",
        detail:
          "Provider machine ownership could not be determined from setup state; review and remove Lando-managed provider machines manually.",
      };
    case "absent":
      return {
        ...base,
        target: "Lando-managed provider machines",
        status: "skipped",
        detail: "No managed provider machine is recorded in setup state.",
      };
  }
};

const shellEntriesStep = (
  profilePath: string,
  exists: (path: string) => boolean,
  readText: (path: string) => string,
  ownership: { readonly mode: UninstallMode | undefined; readonly userDataRoot: string },
): UninstallPlanStep => {
  const base = {
    id: "shell-entries",
    label: "shell entries",
    target: profilePath,
    destructive: false,
  };
  if (!exists(profilePath)) {
    return {
      ...base,
      status: "skipped",
      detail: "No shell profile with a Lando shellenv block is present.",
    };
  }
  const content = tryReadText(profilePath, readText);
  if (content === undefined) {
    return {
      ...base,
      status: "manual",
      detail: "Could not read the shell profile; not rewriting it.",
    };
  }
  const blocks = inspectShellenvBlocks(content, ownsShellenvRoot(ownership.userDataRoot));
  if (!blocks.found) {
    return {
      ...base,
      status: "skipped",
      detail: "No delimited Lando shellenv block is present in the shell profile.",
    };
  }
  if (ownership.mode !== "purge") {
    return {
      ...base,
      status: "manual",
      detail: "Strip the delimited Lando shellenv block from the shell profile.",
    };
  }
  return {
    ...base,
    status: blocks.manual ? "manual" : blocks.stripped ? "owned" : "user-owned",
    detail: [
      ...(blocks.stripped
        ? ["Strip this install's delimited Lando shellenv blocks from the shell profile."]
        : []),
      ...blocks.foreignRoots.map((root) => `Leave the shellenv block for data root ${root} in place.`),
      ...(blocks.manual
        ? [
            "A shellenv block has a missing or unparseable data root; remove it by hand if it belongs to this install.",
          ]
        : []),
    ].join(" "),
  };
};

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

const stepWithMode = (step: UninstallPlanStep, mode: UninstallMode): UninstallPlanStep => {
  if (mode === "keep-data" && keepDataProtectedStepIds.has(step.id)) {
    return {
      ...step,
      status: "skipped",
      detail:
        step.id === "running-apps"
          ? "Preserved by --keep-data; rerun with --purge to check for running apps."
          : step.id === "managed-provider-machines"
            ? "Preserved by --keep-data because the managed machine contains app volumes; --purge removes it."
            : step.id === "podman-network-definitions"
              ? "Preserved by --keep-data along with the managed machine; review after --purge."
              : step.id === "managed-provider-runtime"
                ? "Preserved by --keep-data to retain machine ownership state and the runtime bundle."
                : step.id === "mutagen-binary" || step.id === "mutagen-agents"
                  ? "Preserved by --keep-data so accelerated file-sync sessions can reconnect."
                  : step.id === "runtime-service" || step.id === "host-proxy-sessions"
                    ? "Preserved by --keep-data so running Lando apps retain runtime connectivity."
                    : "Preserved by --keep-data; rerun with --purge to remove this state.",
    };
  }
  return step;
};

const buildRunningAppsStep = async (
  userDataRoot: string,
  userCacheRoot: string,
  listDiscoveredApps?: (userDataRoot: string, userCacheRoot: string) => Promise<ReadonlyArray<DiscoveredApp>>,
): Promise<UninstallPlanStep> => {
  const base = {
    id: "running-apps",
    label: "running Lando apps and provider resources",
    destructive: true,
  };
  if (listDiscoveredApps === undefined) {
    // Fail closed: cannot verify safety, so refuse to proceed
    return {
      ...base,
      target: "Lando apps",
      status: "user-owned" as const,
      detail:
        "Cannot verify whether Lando apps are running; discovery failed (container runtime unavailable). Uninstall cannot proceed safely.",
    };
  }
  try {
    const apps = await listDiscoveredApps(userDataRoot, userCacheRoot);
    if (apps.length === 0) {
      return {
        ...base,
        target: "Lando apps",
        status: "owned" as const,
        detail:
          "No running Lando apps found. Will clean up leftover Lando-labeled containers, networks and volumes, then this cache root's built images on host Docker and Podman before deleting caches. Foreign tags and in-use images are retained.",
      };
    }
    const appList = apps.map((app) => app.appId).join(", ");
    return {
      ...base,
      target: `${apps.length} app${apps.length === 1 ? "" : "s"}: ${appList}`,
      status: "owned" as const,
      detail: `Found ${apps.length} running Lando app${apps.length === 1 ? "" : "s"}. Will stop and remove ${apps.length === 1 ? "it" : "them"} along with unused Lando networks and volumes, then this cache root's built images on host Docker and Podman before deleting caches. Foreign tags and in-use images are retained.`,
    };
  } catch (cause) {
    // Fail closed: discovery failed, cannot verify safety
    const error = causeMessage(cause);
    return {
      ...base,
      target: "Lando apps",
      status: "user-owned" as const,
      detail: `Cannot verify whether Lando apps are running; discovery failed: ${error.replace(/\.+$/u, "")}. Uninstall cannot proceed safely.`,
    };
  }
};

const RETAIN_INSTALL_DETAIL = "Preserve for a rerun after the protected-path refusal is resolved.";

/** ENOENT means the target is already gone. Any other resolution failure must not become a delete. */
const canonicalPurgeTarget = async (path: string): Promise<string | undefined> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw new UninstallProtectedPathError({
      message: `Lando could not prove that protected paths are outside "${path}".`,
      remediation: `Make "${path}" accessible, then rerun uninstall.`,
    });
  }
};

interface UninstallPlanBuild {
  readonly steps: ReadonlyArray<UninstallPlanStep>;
  readonly contributionBindings: ReadonlyMap<string, ContributionBinding>;
  readonly resourceCleanup?: PreparedUninstallCleanup;
  /** One teardown resolution carrying protection, preparation, and cleanup for this operation. */
  readonly privateRuntimeResolution?: ManagedRuntimeTeardownResolution;
  readonly protection?: {
    readonly targets: ReadonlyMap<string, readonly string[]>;
    readonly read: NonNullable<ReturnType<typeof makePurgePathGuard>>;
    readonly state: PurgeProtection;
    readonly kept: ReadonlyMap<string, readonly string[]>;
    readonly installFiles: readonly string[];
    readonly skippedSweep?: readonly string[];
  };
}

const refusalDetail = (error: UninstallProtectedPathError): string => `${error.message} ${error.remediation}`;

const holdsInstallFile = (target: string, installFiles: readonly string[]): boolean => {
  const root = canonicalRoot(target);
  return installFiles.some((file) => isPathWithin(root, canonicalRoot(file)));
};

const keptPaths = (
  targets: readonly string[],
  kept: ReadonlyMap<string, readonly string[]>,
): readonly string[] => [...new Set(targets.flatMap((target) => kept.get(target) ?? []))];

const skippedSweepDetail = (kept: readonly string[]): string =>
  `Skipped provider resource cleanup because ${keptDetail(kept)} Managed storage is kept. Remove leftover containers yourself if any remain.`;

const presentUninstallPlan = ({ steps, protection }: UninstallPlanBuild): readonly UninstallPlanStep[] =>
  steps.map((step) => {
    if (step.status !== "owned" || protection === undefined) return step;
    const targets = protection.targets.get(step.id) ?? [];
    if (protection.state._tag === "blocked") {
      if (targets.length > 0)
        return { ...step, status: "manual", detail: refusalDetail(protection.state.error) };
      if (
        step.id === "installed-binary" ||
        step.id === "install-record" ||
        targets.some((target) => holdsInstallFile(target, protection.installFiles))
      ) {
        return { ...step, status: "manual", detail: RETAIN_INSTALL_DETAIL };
      }
      return step;
    }
    if (step.id === "running-apps" && protection.skippedSweep !== undefined) {
      return { ...step, detail: skippedSweepDetail(protection.skippedSweep) };
    }
    const kept = keptPaths(targets, protection.kept);
    if (kept.length === 0) return step;
    return {
      ...step,
      detail: `${step.detail} Will keep ${kept.map((path) => `"${path}"`).join(", ")}.`,
    };
  });

export const buildUninstallPlan = async (
  options: UninstallOptions = {},
  mode?: UninstallMode,
  platform: ReturnType<typeof normalizeHostPlatform> = normalizeHostPlatform(),
  hostMaintenanceRegistry: Option.Option<HostMaintenanceRegistryShape> = Option.none(),
  receipts: ReadonlyArray<HostChangeReceipt> = [],
  unreadableReceipts?: UnreadableReceipts,
): Promise<ReadonlyArray<UninstallPlanStep>> => {
  const built = await buildUninstallPlanWithContributions(
    { ...options, paths: uninstallPaths(options) },
    mode,
    platform,
    hostMaintenanceRegistry,
    receipts,
    unreadableReceipts,
  );
  return presentUninstallPlan(built);
};

const buildUninstallPlanWithContributions = async (
  options: LocatedUninstall,
  mode?: UninstallMode,
  platform: ReturnType<typeof normalizeHostPlatform> = normalizeHostPlatform(),
  hostMaintenanceRegistry: Option.Option<HostMaintenanceRegistryShape> = Option.none(),
  receipts: ReadonlyArray<HostChangeReceipt> = [],
  unreadableReceipts?: UnreadableReceipts,
): Promise<UninstallPlanBuild> => {
  const { paths } = options;
  const { userDataRoot, userCacheRoot, userConfRoot } = paths.roots;
  const exists = options.exists ?? existsSync;
  const machineClassification =
    options.readManagedProviderMachine?.(userDataRoot) ??
    classifyManagedProviderMachine(userDataRoot, undefined, platform);
  const binaryStep = installedBinaryStep(paths.installRecordFile);
  const runtimeDir = paths.runtimeDir;
  const managedProviderRuntime = join(userDataRoot, "providers", "provider-lando");
  const hostProxySessions = paths.hostProxyRunRoot;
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
  const mutagenBinary = join(paths.binDir, paths.platform === "win32" ? "mutagen.exe" : "mutagen");
  const mutagenAgents = join(paths.binDir, "mutagen-agents");
  const globalAppState = paths.globalAppRoot;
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
  const checkProtectedPaths =
    mode === "purge"
      ? makePurgePathGuard(
          Option.getOrUndefined(hostMaintenanceRegistry),
          {
            platform,
            userDataRoot,
            receipts,
          },
          gitProtection,
        )
      : undefined;
  const recursiveTargets = new Map<string, readonly string[]>();
  const removalStep = (step: UninstallPlanStep, additionalTarget?: string): UninstallPlanStep => {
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

  const steps: UninstallPlanStep[] = [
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
    ...(mode === "purge" ? [] : [binaryStep]),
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
    removalStep({
      id: "user-conf-root",
      label: "user config root",
      target: userConfRoot,
      destructive: true,
      status: pathStatus(userConfRoot, exists),
      detail: "Remove Lando user config directory.",
    }),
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
    ...(mode === "purge" ? [binaryStep] : []),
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
      detail:
        "Remove the install record last, only after executable and shell cleanup completed or were skipped.",
    },
  ];

  const contributionPlan = await Effect.runPromise(
    Effect.result(
      planHostUninstallContributions(Option.getOrUndefined(hostMaintenanceRegistry), {
        platform,
        userDataRoot,
        ...(mode === undefined ? {} : { mode }),
        receipts,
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
  const readProtection = checkProtectedPaths;
  const state = readProtection === undefined ? undefined : await readProtection();
  const kept = new Map<string, readonly string[]>();
  let skippedSweep: readonly string[] | undefined;
  let resolvedState = state;
  if (resolvedState?._tag === "open") {
    try {
      for (const target of new Set([...recursiveTargets.values()].flat())) {
        const canonical = await canonicalPurgeTarget(target);
        if (canonical === undefined) continue;
        const pathsKept = overlappingHoles(canonical, resolvedState.holes).map((hole) => hole.path);
        if (pathsKept.length > 0) kept.set(target, pathsKept);
      }
      const storage = join(paths.runtimeDir, "storage");
      const canonical = await canonicalPurgeTarget(storage);
      if (canonical !== undefined) {
        const pathsKept = overlappingHoles(canonical, resolvedState.holes).map((hole) => hole.path);
        if (pathsKept.length > 0) skippedSweep = pathsKept;
      }
    } catch (cause) {
      if (!(cause instanceof UninstallProtectedPathError)) throw cause;
      resolvedState = { _tag: "blocked", error: cause };
      kept.clear();
      skippedSweep = undefined;
    }
  }
  const protection =
    readProtection === undefined || resolvedState === undefined
      ? undefined
      : {
          targets: recursiveTargets,
          read: readProtection,
          state: resolvedState,
          kept,
          installFiles:
            binaryStep.status === "owned"
              ? [paths.installRecordFile, binaryStep.target]
              : [paths.installRecordFile],
          ...(skippedSweep === undefined ? {} : { skippedSweep }),
        };
  return {
    steps: withMode,
    contributionBindings: bindings,
    ...(resourceCleanup === undefined ? {} : { resourceCleanup }),
    ...(privateRuntimeResolution === undefined ? {} : { privateRuntimeResolution }),
    ...(protection === undefined ? {} : { protection }),
  };
};

const writeUninstallReport = async (input: {
  readonly reportPath: string;
  readonly mode: UninstallMode;
  readonly steps: ReadonlyArray<UninstallStepResult>;
  readonly engines?: ReadonlyArray<PurgeEngineReport>;
}): Promise<string> => {
  const report: UninstallReport = {
    status: input.steps.some((step) => step.outcome === "failed") ? "failed" : "completed",
    mode: input.mode,
    updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    steps: input.steps,
    ...(input.engines === undefined || input.engines.length === 0 ? {} : { engines: input.engines }),
  };
  await writeFileAtomicViaRename(input.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return input.reportPath;
};

// Setup writes these into bin without an install record. They are Lando's own
// tools, so a purge with no record may still remove the data root. Any other
// name (a foreign `lando`, a backup, a user file) keeps the root.
const MANAGED_BIN_ENTRY_NAMES = new Set([
  "mutagen",
  "mutagen.exe",
  "mutagen-agents",
  "mkcert",
  "mkcert.exe",
  "mkcert.sha256",
  ".mkcert.version",
]);

const binDirHoldsPreservedEntry = (binDir: string): boolean => {
  let names: string[];
  try {
    names = readdirSync(binDir);
  } catch {
    return false;
  }
  return names.some((name) => !MANAGED_BIN_ENTRY_NAMES.has(name));
};

/** What the uninstall entry resolved before execution: receipts, and the plan it already built. */
interface UninstallExecution {
  readonly receipts: ReadonlyArray<HostChangeReceipt>;
  readonly receiptStore?: HostChangeReceiptStore;
  readonly runner?: Context.Service.Shape<typeof ProcessRunner>;
  readonly planBuild?: UninstallPlanBuild;
}

const undoRedactor = createStandaloneRedactor("secrets");

const executeUninstall = async (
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
  const refreshProtection = async (): Promise<PurgeProtection | undefined> => {
    if (protection === undefined) return undefined;
    protectionState = await protection.read();
    return protectionState;
  };
  const holesFor = (holes: readonly ResolvedProtectedPath[]): readonly ResolvedProtectedPath[] =>
    keptStorage === undefined ? holes : [...holes, keptStorage];
  const removeTree = async (target: string): Promise<readonly string[]> => {
    if (unresolvedContainment !== undefined) throw unresolvedContainment;
    const state = await refreshProtection();
    if (state?._tag === "blocked") throw state.error;
    if (state?._tag === "open") return removeExcept(target, holesFor(state.holes));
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
  // Roots may be one directory (macOS keeps config and data together) or nest
  // through overrides. A step whose target holds the data root must not bypass
  // the data root's guards, so it waits at its place for that root's fate.
  const dataRoot = canonicalRoot(userDataRoot);
  const heldByDataRoot: {
    readonly index: number;
    readonly step: Extract<UninstallPlanStep, { readonly status: "owned" }>;
  }[] = [];

  for (const step of steps) {
    const contribution = contributionBindings.get(step.id);
    if (contribution !== undefined) {
      // Contributed steps never fall through to generic remove(step.target), and
      // only owned ones reach the maintainer's execute.
      if (step.status !== "owned") {
        executed.push(skippedStepResult(step));
        continue;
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
      continue;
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
        break;
      }
      if (step.status !== "owned") {
        executed.push(skippedStepResult(step));
        continue;
      }
      // Discovery succeeded: re-list for a fresh snapshot, then sweep leftover
      // Lando containers, networks, and volumes even when no app is running.
      try {
        // A provider volume sweep deletes directories inside managed storage and cannot keep a hole.
        const state = await refreshProtection();
        if (state?._tag === "blocked") {
          unresolvedContainment = state.error;
          executed.push(protectedFailure(step, state.error));
          continue;
        }
        if (state?._tag === "open") {
          const canonical = await canonicalPurgeTarget(runtimeStorage);
          const kept =
            canonical === undefined ? [] : overlappingHoles(canonical, state.holes).map((hole) => hole.path);
          if (canonical !== undefined && kept.length > 0) {
            keptStorage = { path: runtimeStorage, canonical };
            executed.push({
              ...step,
              outcome: "completed",
              detail: skippedSweepDetail(kept),
            });
            continue;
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
        break;
      }
      continue;
    }
    if (step.id === "host-proxy-sessions" && step.status === "owned") {
      try {
        const retained: string[] = [];
        await options.teardownHostProxySessions(
          userDataRoot,
          protection === undefined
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
      continue;
    }
    if (step.id === GIT_IGNORE_STEP) {
      executed.push(
        mode === "purge" && step.status === "owned"
          ? await Effect.runPromise(
              removeGitIgnoreBlock({ env: options.env ?? process.env, userDataRoot }, step),
            )
          : skippedStepResult(step),
      );
      continue;
    }
    if (step.id === "shell-entries") {
      // keep-data leaves every block. Purge still strips readable profiles when
      // one sibling is unreadable; that sibling stays manual and holds the record.
      if (step.status !== "owned" && !(mode === "purge" && step.status === "manual")) {
        executed.push(skippedStepResult(step));
        continue;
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
      continue;
    }
    const targets = protection?.targets.get(step.id);
    if (targets !== undefined && step.status === "owned") {
      const state = await refreshProtection();
      if (state?._tag === "blocked") {
        executed.push(protectedFailure(step, state.error));
        continue;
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
            continue;
          }
          if (state?._tag === "open") {
            for (const target of purgeTargets) await canonicalPurgeTarget(target);
          }
        } catch (cause) {
          if (!(cause instanceof UninstallProtectedPathError)) throw cause;
          unresolvedContainment = cause;
          executed.push(protectedFailure(step, cause));
          continue;
        }
      }
      executed.push(skippedStepResult(step));
      continue;
    }
    const installFile = step.id === "installed-binary" || step.id === "install-record";
    if (!installFile && step.id !== "user-data-root" && isPathWithin(canonicalRoot(step.target), dataRoot)) {
      heldByDataRoot.push({ index: executed.length, step });
      executed.push({ ...step, outcome: "manual" });
      continue;
    }
    try {
      if (protection !== undefined && installFile) {
        const state = await refreshProtection();
        if (unresolvedContainment === undefined && state?._tag === "open") {
          try {
            for (const target of new Set([...protection.targets.values()].flat())) {
              await canonicalPurgeTarget(target);
            }
            await assertPurgeTreeResolvable(userDataRoot);
          } catch (cause) {
            if (!(cause instanceof UninstallProtectedPathError)) throw cause;
            unresolvedContainment = cause;
          }
        }
        if (unresolvedContainment !== undefined || state?._tag === "blocked") {
          executed.push({
            ...step,
            outcome: "manual",
            detail: RETAIN_INSTALL_DETAIL,
          });
          continue;
        }
      }
      if (
        step.id === "install-record" &&
        !["installed-binary", "shell-entries"].every((id) =>
          executed.some((entry) => {
            if (entry.id !== id) return false;
            if (entry.outcome === "completed" || entry.outcome === "skipped") return true;
            // keep-data deliberately leaves the shellenv block. That is resolved
            // cleanup, not a reason to keep a record pointing at a deleted binary.
            return mode === "keep-data" && id === "shell-entries" && entry.outcome === "manual";
          }),
        )
      ) {
        executed.push({
          ...step,
          outcome: "manual",
          detail: "Preserve the install record until executable and shell cleanup is resolved.",
        });
        continue;
      }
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
        continue;
      }
      if (
        step.id === "user-data-root" &&
        (existsSync(recordFile) || binDirHoldsPreservedEntry(paths.binDir))
      ) {
        // Defer while the record is still present, or while bin holds a file this
        // uninstall did not install. Managed setup tools do not count: with no
        // record there is nothing later to retire, so purge removes the root now.
        executed.push({
          ...step,
          outcome: "manual",
          detail: existsSync(recordFile)
            ? "Preserve the data root until the install record is removed."
            : "Preserve the data root because its bin directory holds a file Lando did not install.",
        });
        continue;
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
        continue;
      }
      let retained: readonly string[] = [];
      if (step.id === "runtime-service") {
        const state = await refreshProtection();
        if (state?._tag === "blocked") throw state.error;
        const teardownResolution =
          state !== undefined && process.platform === "linux"
            ? (privateRuntimeResolution ??
              (await Effect.runPromise(
                resolveManagedRuntimeTeardown(step.target, runtimeBaseSeams(options)),
              )))
            : undefined;
        const privateRuntime = teardownResolution?.privateRuntimeDir;
        if (privateRuntime !== undefined) {
          // Revalidate the selected base before any destructive cleanup, never falling through.
          await Effect.runPromise(assertManagedRuntimeBaseUsable(privateRuntime, runtimeBaseSeams(options)));
        }
        const keptIn = async (path: string): Promise<readonly string[]> => {
          if (state?._tag !== "open") return [];
          const canonical = await canonicalPurgeTarget(path);
          return canonical === undefined
            ? []
            : overlappingHoles(canonical, state.holes).map((hole) => hole.path);
        };
        const kept = [
          ...(await keptIn(step.target)),
          ...(privateRuntime === undefined ? [] : await keptIn(privateRuntime)),
        ];
        if (kept.length > 0 && state?._tag === "open") {
          const holes = holesFor(state.holes);
          retained = [
            ...(await removeExcept(step.target, holes)),
            ...(privateRuntime === undefined ? [] : await removeExcept(privateRuntime, holes)),
          ];
          executed.push(removalDetail(step, [...new Set(retained)]));
          continue;
        }
        if (options.remove === undefined) {
          await defaultRemoveRuntimeDir(step.target, {
            userDataRoot,
            hostEnv: options.env ?? process.env,
            ...(options.runtimeDirSeams === undefined ? {} : { runtimeDirSeams: options.runtimeDirSeams }),
            ...(teardownResolution === undefined ? {} : { teardownResolution }),
          });
        } else {
          await options.remove(step.target);
        }
        // Verify removal: lingering mounts or processes can survive a
        // successful-looking rm and would leave the runtime half-removed.
        if (exists(step.target)) {
          throw leftoverUninstallRuntimeDirError(step.target, exists);
        }
      } else if (step.id === "install-record") {
        // Setup rewrites the record under this lock; removing it outside the lock could let that
        // rewrite bring the record back.
        await Effect.runPromise(
          withInstallRecordLock(
            step.target,
            "uninstall",
            Effect.gen(function* () {
              const record = yield* readInstallRecord(step.target);
              const destination = record?.data.executable.path;
              if (destination === undefined) return;
              const current = inspectInstallDestination({ recordFile, platform, destination }, record);
              if (Result.isFailure(current)) return yield* current.failure;
              yield* Effect.tryPromise({
                try: async () => {
                  // An install may have acquired the lock since the executable step.
                  if (current.success !== undefined)
                    throw new Error(
                      `Lando was installed at ${destination} during uninstall; rerun uninstall.`,
                    );
                  const directory = installWorkspace(destination);
                  await pruneInstallWorkspace(directory, new Set(), "fail");
                  try {
                    await rmdir(directory);
                  } catch (cause) {
                    if (!isErrnoCode(cause, "ENOENT") && !isErrnoCode(cause, "ENOTEMPTY")) throw cause;
                  }
                  await removeInstallFile(step.target);
                },
                catch: (cause) => cause,
              });
            }),
          ),
        );
      } else if (installFile) {
        const outcome = await Effect.runPromise(
          withInstallRecordLock(
            recordFile,
            "uninstall",
            Effect.gen(function* () {
              const current = inspectOwnedExecutable({ recordFile, platform, destination: step.target });
              if (Result.isFailure(current)) return installedBinaryStep(recordFile, step.target);
              yield* Effect.tryPromise({
                try: () => {
                  const stat = lstatSync(step.target, { throwIfNoEntry: false });
                  if (stat === undefined || !sameExecutableFile(stat, current.success.stat)) {
                    throw new Error(`The executable at ${step.target} changed during uninstall.`);
                  }
                  return removeInstallFile(step.target);
                },
                catch: (cause) => cause,
              });
              return step;
            }),
          ),
        );
        if (outcome.status !== "owned") {
          executed.push(
            outcome.status === "skipped"
              ? { ...step, outcome: "skipped", detail: outcome.detail }
              : { ...step, outcome: "manual", detail: outcome.detail },
          );
          continue;
        }
      } else {
        retained = await removeTree(step.target);
      }

      if (step.id === "install-record" && mode === "purge") {
        const binaryResolved = executed.some(
          (entry) =>
            entry.id === "installed-binary" && (entry.outcome === "completed" || entry.outcome === "skipped"),
        );
        // Never remove the data root after install-record when a contribution blocked
        // it: that path previously bypassed the earlier user-data-root guard and
        // destroyed residual evidence (report target, markers) needed for resume.
        if (binaryResolved && !blockUserDataRoot && !binDirHoldsPreservedEntry(paths.binDir)) {
          const deferred = executed.findIndex((entry) => entry.id === "user-data-root");
          const deferredStep = steps.find((entry) => entry.id === "user-data-root");
          try {
            const retainedRoot = await removeTree(userDataRoot);
            if (executed[deferred]?.outcome === "manual" && deferredStep?.status === "owned") {
              executed[deferred] =
                retainedRoot.length === 0
                  ? {
                      ...deferredStep,
                      outcome: "completed",
                      detail: "Removed the data root after the install record.",
                    }
                  : removalDetail(deferredStep, retainedRoot);
            }
          } catch (cause) {
            if (
              !(cause instanceof UninstallProtectedPathError) ||
              deferredStep === undefined ||
              deferred === -1
            )
              throw cause;
            executed[deferred] = protectedFailure(deferredStep, cause);
          }
        }
      }

      executed.push(
        retained.length === 0 ? { ...step, outcome: "completed" } : removalDetail(step, retained),
      );
    } catch (cause) {
      if (cause instanceof UninstallProtectedPathError) {
        unresolvedContainment = cause;
        executed.push(protectedFailure(step, cause));
        continue;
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
      if (["managed-provider-machines", "runtime-service", "mutagen-binary"].includes(step.id)) break;
    }
  }

  for (const { index, step } of heldByDataRoot) {
    try {
      if (existsSync(userDataRoot)) {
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
    const reportTarget = existsSync(userDataRoot)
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

export const uninstall = Effect.fn("AppOperation.uninstall")(function* (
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
  | HostChangeFailedError,
  PrivateFileAccessService
> {
  const paths = yield* Effect.try({
    try: () => uninstallPaths(options, coldConfig),
    catch: configRootFailure,
  });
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
  const dryRun = options.dryRun === true;
  const yes = options.yes === true;
  const requestedMode: UninstallMode | undefined =
    options.purge === true ? "purge" : options.keepData === true ? "keep-data" : undefined;
  const mode = requestedMode ?? "keep-data";
  const platform = normalizeHostPlatform();
  const receiptStore =
    options.hostChangeReceipts ??
    makeHostChangeReceiptStore(
      makeStateStore({
        privateFileAccess,
        roots: paths.roots,
        writer: CORE_VERSION,
      }),
    );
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
  yield* validateUndoSelection(receipts, options.undo ?? [], mode, unreadableReceipts);
  const forgetEngines = options.forgetEngines ?? [];
  if (forgetEngines.length > 0 && mode !== "purge")
    // The engine list is unknown until the plan is built, but `--forget-engine` without `--purge`
    // can never be valid, so refuse before reading anything.
    yield* validateForgetEngines([], forgetEngines, mode);
  if (!dryRun && yes && mode === "purge" && process.platform === "linux")
    yield* refuseRelocatedManagedStorage(paths);

  if (!dryRun && yes) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const planBuild = yield* Effect.promise(() =>
          buildUninstallPlanWithContributions(
            resolvedOptions,
            mode,
            platform,
            hostMaintenanceRegistry,
            receipts,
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
        return yield* Effect.promise(() =>
          executeUninstall(resolvedOptions, mode, hostMaintenanceRegistry, sessionElevate, {
            receipts,
            receiptStore,
            ...(runner === undefined ? {} : { runner }),
            ...(planBuild === undefined ? {} : { planBuild }),
          }),
        );
      }),
    );
  }

  try {
    const built = yield* Effect.promise(() =>
      buildUninstallPlanWithContributions(
        resolvedOptions,
        mode,
        platform,
        hostMaintenanceRegistry,
        receipts,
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
