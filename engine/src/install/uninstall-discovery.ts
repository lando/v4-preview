// allow: SIZE_OK — one purge plan/cleanup coordinator keeps preflight, sweep, and private reset ordering in one seam.
import { describeEngineClaim, groupClaimsByEngine } from "@lando/container-runtime/purge-placement";
import { makeLandoPaths, normalizeHostPlatform } from "@lando/paths";
import type { ProviderUnavailableError } from "@lando/sdk/errors";
import { causeMessage } from "@lando/sdk/errors";
import type {
  LandoPluginModule,
  ProviderPurgeClaim,
  ProviderPurgeForgottenEngine,
  ProviderPurgeHook,
  ProviderPurgeResult,
} from "@lando/sdk/plugins";
import { Effect, Result } from "effect";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import type {
  DiscoveredApp,
  PreparedUninstallCleanup,
  UnattributableRecord,
} from "../operations/uninstall.ts";
import { classifyManagedProviderMachine } from "../runtime/managed-provider-machine.ts";
import { artifactBuildStoreKey } from "../services/build-artifact-name.ts";
import {
  type PrivateEngineScope,
  boundedInspectionReason,
  describePrivateEngineInspection,
  inspectPrivateEngine,
  resetLinuxRuntime,
} from "./private-engine.ts";
import type { PurgeEngineReport, PurgeEngineResult } from "./purge-engine-report.ts";
import { UninstallRelocatedStorageError, inspectUninstallStorage } from "./relocated-storage-refusal.ts";
import {
  UNINSTALL_CLEANUP_REMEDIATION,
  UninstallResourceCleanupError,
  boundedCleanupList,
  plural,
  uninstallCleanupFailure,
} from "./uninstall-cleanup-error.ts";
import {
  type RuntimeExec,
  type UninstallRuntimeSeams,
  availableUninstallRuntimes,
  defaultRuntimeExec,
  inspectManagedDirState,
  probeManagedProviderMachine,
  uninstallRuntimes,
} from "./uninstall-runtime.ts";
import { assertUninstallSyncSafe } from "./uninstall-sync-preflight.ts";

export type UninstallProviderHook = { readonly providerId: string; readonly purge: ProviderPurgeHook };

type SharedEngineReport = Extract<PurgeEngineReport, { readonly scope: "data-root" }>;
type PrivateStorageReport = Extract<PurgeEngineReport, { readonly scope: "private-storage" }>;
type SharedEngineState = {
  readonly kind: "data-root";
  readonly report: SharedEngineReport;
  result?: PurgeEngineResult;
  outsideScope?: number;
};
type PrivateStorageState = {
  readonly kind: "private-storage";
  readonly report: PrivateStorageReport;
  result?: PurgeEngineResult;
};
type EngineState = SharedEngineState | PrivateStorageState;

const engineReport = (state: EngineState): PurgeEngineReport => {
  switch (state.kind) {
    case "data-root":
      return {
        ...state.report,
        ...(state.outsideScope === undefined ? {} : { outsideScope: state.outsideScope }),
        ...(state.result === undefined ? {} : { result: state.result }),
      };
    case "private-storage":
      return { ...state.report, ...(state.result === undefined ? {} : { result: state.result }) };
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
};

type PurgeSweep = {
  readonly providerId: string;
  /** No unverified claims or unattributable records: safe to skip for a created private VM. */
  readonly skippable: boolean;
  readonly sweep: () => Effect.Effect<ProviderPurgeResult, ProviderUnavailableError>;
  readonly engine: SharedEngineState;
};

/** A recorded resource that names no engine, so no waiver can cover it. */
const unattributableLine = (input: {
  readonly providerId: string;
  readonly kind: string;
  readonly appRoots: ReadonlyArray<string>;
  readonly resources: number;
}): string =>
  `${input.providerId}: a recorded ${input.kind.replace("-", " ")} for ${input.appRoots.join(", ")} (${plural(input.resources, "resource")}) names no engine, so purge cannot verify it and \`--forget-engine\` cannot waive it.`;

export const providerPurgeHooks = (
  modules: readonly Pick<LandoPluginModule, "runtimeProviders">[],
): readonly UninstallProviderHook[] =>
  modules.flatMap((module) =>
    [...(module.runtimeProviders?.values() ?? [])].flatMap(({ id, purge }) =>
      purge === undefined ? [] : [{ providerId: id, purge }],
    ),
  );

const summary = (result: ProviderPurgeResult): string =>
  [
    `${result.endpoint}: removed ${plural(result.removed.length, "resource")}.`,
    ...(result.retained.length === 0 ? [] : [`Kept: ${boundedCleanupList(result.retained)}.`]),
    ...(result.failed.length === 0 ? [] : [`Failed: ${boundedCleanupList(result.failed)}.`]),
    ...(result.outsideScope === 0
      ? []
      : [`Left ${plural(result.outsideScope, "resource")} from other installations in place.`]),
    ...(result.forgotten === undefined || result.forgotten.length === 0
      ? []
      : [
          `Forgot Lando's records for ${result.forgotten.map((entry) => `${entry.endpoint} (${entry.engine.slice(0, 12)})`).join(", ")}; the waiver itself removed nothing there.`,
        ]),
  ].join(" ");

const claimDetail = (claims: ReadonlyArray<ProviderPurgeClaim>, providerId: string): readonly string[] =>
  groupClaimsByEngine(claims).map(
    (group) => `${providerId}: ${describeEngineClaim(group)}; Lando leaves those records untouched.`,
  );

const inspectPrivateEngines = async (input: {
  readonly exec: RuntimeExec;
  readonly platform: NodeJS.Platform;
  readonly userDataRoot: string;
  readonly seams: UninstallRuntimeSeams;
}): Promise<{
  readonly details: readonly string[];
  readonly hasPrivateRuntime: boolean;
  readonly engines: readonly PrivateEngineScope[];
}> => {
  const placement = input.platform === "linux" ? "linux-runtime" : "created-machine";
  try {
    if (input.platform === "linux") {
      const paths = makeLandoPaths({ userDataRoot: input.userDataRoot });
      const storagePlacement = await inspectUninstallStorage({
        runtimeDir: paths.runtimeDir,
        userDataRoot: input.userDataRoot,
      });
      if (storagePlacement instanceof UninstallRelocatedStorageError) throw storagePlacement;
      const unresolved =
        storagePlacement.runtime.kind === "unresolved"
          ? storagePlacement.runtime
          : storagePlacement.storage.kind === "unresolved"
            ? storagePlacement.storage
            : undefined;
      if (unresolved !== undefined)
        return {
          hasPrivateRuntime: true,
          details: [
            `Lando could not inspect its runtime storage at ${unresolved.path} (${
              unresolved.cause === undefined ? "not a directory" : boundedInspectionReason(unresolved.cause)
            }).`,
          ],
          engines: [
            {
              provider: "lando",
              placement,
              endpoint: paths.providerSocketPath,
              inspection: {
                status: "uninspected",
                reason:
                  unresolved.cause === undefined
                    ? `runtime storage at ${unresolved.path} is not a directory`
                    : `runtime storage at ${unresolved.path} could not be read (${boundedInspectionReason(unresolved.cause)})`,
              },
            },
          ],
        };
      if (storagePlacement.runtime.kind !== "directory" || storagePlacement.storage.kind !== "directory")
        return { details: [], hasPrivateRuntime: false, engines: [] };
      const storageState = await inspectManagedDirState(paths.runtimeStorageDir);
      if (storageState.kind === "absent" || storageState.kind === "empty")
        return { details: [], hasPrivateRuntime: false, engines: [] };
      const runtime = uninstallRuntimes(input.userDataRoot, "linux", input.seams.hostEnv ?? process.env)[0];
      if (runtime === undefined) return { details: [], hasPrivateRuntime: false, engines: [] };
      const scope = await inspectPrivateEngine({ exec: input.exec, runtime, seams: input.seams });
      return {
        hasPrivateRuntime: true,
        details: [describePrivateEngineInspection(scope)],
        engines: [scope],
      };
    }
    const runtimes = await availableUninstallRuntimes({
      userDataRoot: input.userDataRoot,
      platform: input.platform,
      exec: input.exec,
      seams: input.seams,
    });
    if (runtimes.length === 0) return { details: [], hasPrivateRuntime: false, engines: [] };
    const scopes = await Promise.all(
      runtimes.map((runtime) => inspectPrivateEngine({ exec: input.exec, runtime, seams: input.seams })),
    );
    return {
      hasPrivateRuntime: true,
      details: scopes.map(describePrivateEngineInspection),
      engines: scopes,
    };
  } catch (cause) {
    if (cause instanceof UninstallRelocatedStorageError) throw cause;
    const reason = boundedInspectionReason(cause);
    const endpoint =
      uninstallRuntimes(input.userDataRoot, input.platform, input.seams.hostEnv ?? process.env)[0]
        ?.endpoint ?? makeLandoPaths({ userDataRoot: input.userDataRoot }).providerSocketPath;
    return {
      hasPrivateRuntime: true,
      details: [`Lando's private managed runtime storage could not be counted (${reason}).`],
      engines: [
        {
          provider: "lando",
          placement,
          endpoint,
          inspection: { status: "uninspected", reason },
        },
      ],
    };
  }
};

const verifiedCreatedMachine = async (input: {
  readonly exec: RuntimeExec;
  readonly platform: NodeJS.Platform;
  readonly userDataRoot: string;
  readonly seams: UninstallRuntimeSeams;
}): Promise<boolean> => {
  const hostEnv = input.seams.hostEnv ?? process.env;
  const platform = normalizeHostPlatform({ platform: input.platform, env: { ...hostEnv } });
  if (platform !== "darwin" && platform !== "win32") return false;
  const machine = classifyManagedProviderMachine(input.userDataRoot, undefined, platform);
  if (machine.ownership !== "owned") return false;
  const runtime = uninstallRuntimes(input.userDataRoot, input.platform, hostEnv).find(
    ({ managedSpawn }) => managedSpawn === "connection",
  );
  if (runtime === undefined) return false;
  try {
    return (
      (await probeManagedProviderMachine({
        runtime,
        machine,
        exec: input.exec,
        hostEnv,
      })) !== undefined
    );
  } catch {
    return false;
  }
};

export const makePrepareUninstallCleanup =
  (
    hooks: readonly UninstallProviderHook[],
    exec: RuntimeExec = defaultRuntimeExec,
    platform: NodeJS.Platform = process.platform,
    seams: UninstallRuntimeSeams = {},
  ) =>
  async (
    userDataRoot: string,
    userCacheRoot: string,
    forgetEngines?: readonly string[],
  ): Promise<PreparedUninstallCleanup> => {
    const claims: ProviderPurgeClaim[] = [];
    const forgotten: ProviderPurgeForgottenEngine[] = [];
    const unattributable: UnattributableRecord[] = [];
    const env = seams.hostEnv ?? { ...process.env };
    const dataRoot = await Effect.runPromise(canonicalMissingAppRoot(userDataRoot));
    const buildStore = await Effect.runPromise(artifactBuildStoreKey(userCacheRoot));
    const input = {
      platform: normalizeHostPlatform({ platform, env: { ...env } }),
      env,
      dataRoot,
      buildStore,
      ...(forgetEngines === undefined ? {} : { forgetEngines }),
    };
    // In-VM resources of a verified Lando-created VM go with the VM. Its provider hook still
    // reads and validates ownership records, but skips live inventory and sweep.
    const skipCreatedMachineHook = await verifiedCreatedMachine({
      exec,
      platform,
      userDataRoot,
      seams,
    });
    const createdMachineInput = { ...input, skipLiveResources: true };
    const observed = await Effect.runPromise(
      Effect.forEach(hooks, ({ providerId, purge }) =>
        Effect.map(
          Effect.result(
            purge(skipCreatedMachineHook && providerId === "lando" ? createdMachineInput : input),
          ),
          (result) => ({ providerId, result }),
        ),
      ),
    );
    const apps: DiscoveredApp[] = [];
    const details: string[] = [];
    const sweeps: PurgeSweep[] = [];
    const engineStates: EngineState[] = [];
    const observations = observed.flatMap(({ providerId, result }) => {
      if (Result.isFailure(result)) {
        throw uninstallCleanupFailure(
          `Cannot inspect ${providerId} resources: ${causeMessage(result.failure)} ${result.failure.remediation.replace(/\.$/u, "")}`,
          result.failure,
        );
      }
      const found = result.success;
      if (!found) return [];
      const claimsFound = found.unverifiedClaims ?? [];
      const unattributableFound = found.unattributableRecords ?? [];
      const skippable = claimsFound.length === 0 && unattributableFound.length === 0;
      claims.push(...claimsFound);
      details.push(...claimDetail(claimsFound, providerId));
      for (const record of unattributableFound) {
        const entry = {
          providerId,
          kind: record.kind,
          appRoots: record.appRoots.map(String),
          resources: record.resources,
        };
        unattributable.push(entry);
        details.push(unattributableLine(entry));
      }
      for (const path of found.unreadableAppliedState ?? [])
        details.push(
          `${providerId}: unreadable applied state at ${path}; resources without independent ownership evidence are retained.`,
        );
      // A verified Lando-created VM is removed whole; its hook only validated records.
      if (skipCreatedMachineHook && providerId === "lando") return [];
      switch (found.kind) {
        case "skipped": {
          details.push(
            found.probeAnswered === true
              ? `${providerId}: ${found.endpoint} answered an identity probe but its resources could not be listed, so cleanup was skipped (${found.reason.replace(/\.$/u, "")}). Reconnect and retry \`lando uninstall --purge --dry-run\` when it is ready.`
              : `${providerId}: no engine answered at ${found.endpoint}; cleanup was skipped (${found.reason.replace(/\.$/u, "")}).`,
          );
          const engine: SharedEngineState = {
            kind: "data-root",
            report: {
              provider: providerId,
              endpoint: found.endpoint,
              scope: "data-root",
              inspection: {
                status: "skipped",
                reason: found.reason,
                ...(found.probeAnswered === undefined ? {} : { probeAnswered: found.probeAnswered }),
              },
            },
          };
          engineStates.push(engine);
          // A skipped engine can still be forgotten, so keep its sweep when it has one.
          if (found.sweep !== undefined) sweeps.push({ providerId, skippable, sweep: found.sweep, engine });
          return [];
        }
        case "reachable": {
          const { container, network, volume, image } = found.counts;
          details.push(
            `${providerId} (${found.endpoint}): this installation owns ${plural(container, "container")}, ${plural(network, "network")}, ${plural(volume, "volume")}, and ${plural(image, "built image")} there.`,
          );
          const engine: SharedEngineState = {
            kind: "data-root",
            report: {
              provider: providerId,
              endpoint: found.endpoint,
              scope: "data-root",
              inspection: { status: "reachable", counts: { container, network, volume, image } },
            },
          };
          engineStates.push(engine);
          apps.push(
            ...found.apps.map(({ appId, appRoot }) => ({
              appId,
              appRoot,
              appName: appId,
              providerId,
              services: [],
            })),
          );
          sweeps.push({ providerId, skippable, sweep: found.sweep, engine });
          return [found];
        }
        default:
          return found satisfies never;
      }
    });
    const runtimeInspection = await inspectPrivateEngines({ exec, platform, userDataRoot, seams });
    engineStates.push(
      ...runtimeInspection.engines.map(
        (scope): PrivateStorageState => ({
          kind: "private-storage",
          report: { ...scope, scope: "private-storage" },
        }),
      ),
    );
    const privateStates = engineStates.filter(
      (state): state is PrivateStorageState => state.kind === "private-storage",
    );
    const scope = runtimeInspection.hasPrivateRuntime
      ? "Resources from other Lando installations on shared engines stay in place."
      : "Resources from other Lando installations stay in place.";
    return {
      apps,
      detail: [...details, ...runtimeInspection.details, scope].join(" "),
      ...(claims.length === 0 ? {} : { claims }),
      ...(unattributable.length === 0 ? {} : { unattributable }),
      // Read lazily: the sweep fills this during cleanup, after the plan is built.
      forgotten: () => [...forgotten],
      engines: () => engineStates.map(engineReport),
      cleanup: async () => {
        const runtimes = await availableUninstallRuntimes({ userDataRoot, platform, exec, seams });
        if (platform === "win32")
          await assertUninstallSyncSafe({
            userDataRoot,
            runtimes,
            exec,
            hostSyncPresent: observations.some(({ syncPresent }) => syncPresent),
            seams,
          });
        const createdMachine = runtimes.some(
          (runtime) => runtime.providerId === "lando" && runtime.managedSpawn === "connection",
        );
        const activeSweeps = createdMachine
          ? sweeps.filter(({ providerId, skippable }) => !(providerId === "lando" && skippable))
          : sweeps;
        const results = await Effect.runPromise(
          Effect.forEach(activeSweeps, ({ sweep }) => Effect.result(sweep())),
        );
        const swept: ProviderPurgeResult[] = [];
        for (const [index, result] of results.entries()) {
          const active = activeSweeps[index];
          if (active === undefined || Result.isFailure(result)) continue;
          swept.push(result.success);
          forgotten.push(...(result.success.forgotten ?? []));
          active.engine.result = {
            action: "swept",
            removed: [...result.success.removed],
            retained: [...result.success.retained],
            failed: [...result.success.failed],
          };
          if (result.success.outsideScope !== 0) active.engine.outsideScope = result.success.outsideScope;
        }
        const blocked = results.find(Result.isFailure);
        if (blocked !== undefined)
          throw uninstallCleanupFailure(
            `Incomplete provider cleanup. ${causeMessage(blocked.failure)} ${blocked.failure.remediation.replace(/\.$/u, "")}`,
            blocked.failure,
          );
        const cleanupDetails = [...details, ...runtimeInspection.details, ...swept.map(summary)];
        const retained = swept.flatMap((result) => result.retained);
        const failed = swept.flatMap((result) => result.failed);
        if (retained.length > 0 || failed.length > 0)
          throw new UninstallResourceCleanupError({
            message: `Incomplete provider cleanup. ${cleanupDetails.join(" ")}`,
            removed: swept.flatMap((result) => result.removed),
            retained,
            failed,
            remediation: UNINSTALL_CLEANUP_REMEDIATION,
          });
        const resetSummaries: string[] = [];
        for (const runtime of runtimes) {
          if (runtime.managedSpawn !== "linux") continue;
          const record = privateStates.find((state) => state.report.placement === "linux-runtime");
          try {
            const reset = await resetLinuxRuntime(exec, runtime, seams);
            if (record !== undefined)
              record.result = {
                action: "reset",
                removed: [...reset.removed],
                retained: [],
                failed: [],
              };
            if (reset.removed.length > 0)
              resetSummaries.push(
                `Removed ${plural(reset.removed.length, "resource")} from Lando's managed runtime.`,
              );
          } catch (cause) {
            if (record !== undefined && cause instanceof UninstallResourceCleanupError)
              record.result = {
                action: "reset",
                removed: [...cause.removed],
                retained: [...cause.retained],
                failed: [...cause.failed],
              };
            throw cause;
          }
        }
        return [...cleanupDetails, ...resetSummaries].join(" ");
      },
    };
  };
