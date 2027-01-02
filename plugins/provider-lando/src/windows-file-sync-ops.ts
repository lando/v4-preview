import { volumeWitnessImage } from "@lando/container-runtime/data-plane";
import { libpodPullDialect } from "@lando/container-runtime/dialect";
import type { PodmanApiClient, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { pullImage as runtimePullImage } from "@lando/container-runtime/image-pull";
import { guardActivePodmanStorage } from "@lando/container-runtime/provider-assembly";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type ContainerDisposition,
  type EngineIdentity,
  type HostPlatform,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { inspectAppliedFileSync, verifiedFileSyncSessions } from "./applied-file-sync.ts";
import {
  inspectRecordedWindowsSyncBinding,
  inspectWindowsSyncHelper,
  prepareRecordedWindowsSyncDisposal,
  removeWindowsSyncHelper,
} from "./windows-sync-helper.ts";
import { quiesceRetainedWindowsSyncWriters } from "./windows-sync-recovery.ts";
import {
  makeWindowsSyncTargetOperations,
  prepareWindowsSyncTargets,
  windowsSyncPermissionsForUser,
} from "./windows-sync-targets.ts";

export interface WindowsFileSyncDeps {
  readonly platform: HostPlatform;
  readonly shouldManageRuntime: boolean;
  readonly ctx: ProviderErrorContext;
  readonly podman?: {
    readonly api: PodmanApiClient;
    readonly readEngineIdentity: Effect.Effect<EngineIdentity | undefined>;
  };
  readonly appliedPlanState?: PluginStateStore;
  readonly ensureEffect: Effect.Effect<void, ProviderUnavailableError>;
}

export type WindowsFileSyncProviderContribution = Pick<
  RuntimeProviderShape,
  | "inspectAppliedFileSync"
  | "prepareFileSyncTargets"
  | "quiesceRetainedFileSync"
  | "disposeFileSyncTargets"
  | "inspectRecordedFileSyncDisposal"
  | "prepareRecordedFileSyncDisposal"
>;

export const makeWindowsFileSyncOps = (
  deps: WindowsFileSyncDeps,
): {
  readonly supportsPreparedVolume: boolean;
  readonly operations: WindowsFileSyncProviderContribution;
} => {
  const { platform, shouldManageRuntime, ctx, podman, appliedPlanState, ensureEffect } = deps;
  const family = hostPlatformFamily(platform);
  if (family !== "win32" || appliedPlanState === undefined || podman === undefined) {
    return { supportsPreparedVolume: false, operations: {} };
  }

  const { api: podmanApi, readEngineIdentity } = podman;
  const windowsSyncImage = volumeWitnessImage.ref;
  if (!shouldManageRuntime || podmanApi.request === undefined) {
    return {
      supportsPreparedVolume: false,
      operations: {
        inspectAppliedFileSync: (plan: AppPlanBase) =>
          inspectAppliedFileSync(appliedPlanState, podmanApi, plan),
      },
    };
  }

  const guarded = guardActivePodmanStorage(podmanApi, {
    providerId: ctx.providerId,
    read: readEngineIdentity,
  });
  const disposalApi = { ...guarded.api, verifyStorage: guarded.verify };
  const windowsSyncTargets = makeWindowsSyncTargetOperations(guarded.api, appliedPlanState, (image) =>
    runtimePullImage(guarded.api, image, {
      ctx,
      dialect: libpodPullDialect,
      policy: "missing",
    }).pipe(
      Effect.asVoid,
      mapFailures((cause) =>
        cause instanceof ProviderUnavailableError
          ? cause
          : new ProviderUnavailableError({
              providerId: "lando",
              operation: "prepareFileSyncTargets",
              message: "Could not prepare the pinned Windows sync helper image.",
              remediation: "Retry after checking the managed Podman image store.",
              cause,
            }),
      ),
    ),
  );

  const resolveVerifiedSessions = (
    plan: AppPlanBase,
    operation: "quiesceRetainedFileSync" | "disposeFileSyncTargets",
    messages: {
      readonly unverified: string;
      readonly unverifiedRemediation: string;
      readonly unsupportedUser: string;
      readonly unsupportedUserRemediation: string;
    },
  ) => {
    const sessions = verifiedFileSyncSessions(plan);
    if (sessions === undefined) {
      return Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation,
          message: messages.unverified,
          remediation: messages.unverifiedRemediation,
        }),
      );
    }
    const resolved: Array<{
      readonly session: (typeof sessions)[number];
      readonly permissions: NonNullable<ReturnType<typeof windowsSyncPermissionsForUser>>;
    }> = [];
    for (const session of sessions) {
      const permissions = windowsSyncPermissionsForUser(plan.services[session.service]?.user);
      if (permissions === undefined) {
        return Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation,
            message: messages.unsupportedUser,
            remediation: messages.unsupportedUserRemediation,
          }),
        );
      }
      resolved.push({ session, permissions });
    }
    return Effect.succeed(resolved);
  };

  return {
    supportsPreparedVolume: true,
    operations: {
      inspectAppliedFileSync: (plan: AppPlanBase) =>
        inspectAppliedFileSync(appliedPlanState, podmanApi, plan),
      prepareFileSyncTargets: (plan: AppPlanBase) =>
        ensureEffect.pipe(
          Effect.andThen(guarded.verify),
          Effect.andThen(prepareWindowsSyncTargets(plan, windowsSyncImage, windowsSyncTargets)),
          Effect.map(({ targets }) => ({
            targets: targets.map(({ session, endpoint, permissions }) => ({
              session,
              endpoint: {
                _tag: "container" as const,
                containerId: endpoint.containerId,
                path: endpoint.path,
                volumeName: endpoint.volumeName,
                permissions,
              },
            })),
          })),
        ),
      quiesceRetainedFileSync: Effect.fn("LandoProvider.quiesceRetainedFileSync")(function* ({
        plan,
        containers: disposition,
      }: {
        readonly plan: AppPlanBase;
        readonly containers: ContainerDisposition;
      }) {
        yield* guarded.verify;
        const specs = yield* resolveVerifiedSessions(plan, "quiesceRetainedFileSync", {
          unverified: "Retained sync plan cannot be verified.",
          unverifiedRemediation: "Restore the recorded app plan before retrying retained cleanup.",
          unsupportedUser: "Retained sync helper ownership has an unsupported service user.",
          unsupportedUserRemediation: "Restore the recorded numeric service user before retrying cleanup.",
        });
        const preparedVolumeNames: string[] = [];
        const targets = yield* Effect.forEach(specs, ({ session, permissions }) =>
          inspectWindowsSyncHelper(guarded.api, appliedPlanState, {
            appId: String(plan.id),
            appName: plan.name,
            root: plan.identity?.appRoot ?? plan.root,
            service: String(session.service),
            mountKey: session.mountKey,
            image: windowsSyncImage,
            owner: permissions.owner,
            group: permissions.group,
          }).pipe(
            Effect.map((owned) => {
              const volumeName = session.target._tag === "volume" ? session.target.name : "";
              if (owned !== undefined) preparedVolumeNames.push(volumeName);
              return {
                volumeName,
                ...(owned !== undefined && "containerId" in owned ? { containerId: owned.containerId } : {}),
              };
            }),
          ),
        );
        const receipts = yield* quiesceRetainedWindowsSyncWriters(guarded.api, plan, targets, disposition);
        return { preparedVolumeNames, ...receipts };
      }),
      inspectRecordedFileSyncDisposal: (app, targets, runtimeObserved) =>
        Effect.forEach(targets, (target) =>
          inspectRecordedWindowsSyncBinding(
            appliedPlanState,
            app,
            target,
            runtimeObserved ? podmanApi : undefined,
          ),
        ).pipe(
          Effect.map((bindings) => ({
            supported: bindings.every((entry) => entry.supported),
            identity: sha256Hex(JSON.stringify(bindings)),
          })),
        ),
      prepareRecordedFileSyncDisposal: ({ app, targets }) =>
        prepareRecordedWindowsSyncDisposal(disposalApi, appliedPlanState, ctx, app, targets),
      disposeFileSyncTargets: Effect.fn("LandoProvider.disposeFileSyncTargets")(function* (
        plan: AppPlanBase,
      ) {
        yield* guarded.verify;
        const owned = yield* resolveVerifiedSessions(plan, "disposeFileSyncTargets", {
          unverified: "The applied accelerated mount plan cannot be verified for cleanup.",
          unverifiedRemediation: "Restore the saved app plan before retrying sync cleanup.",
          unsupportedUser: "Saved sync helper ownership has an unsupported service user.",
          unsupportedUserRemediation: "Restore the applied numeric service user before retrying cleanup.",
        });
        for (const { session, permissions } of owned) {
          yield* removeWindowsSyncHelper(
            disposalApi,
            appliedPlanState,
            {
              appId: String(plan.id),
              appName: plan.name,
              root: plan.identity?.appRoot ?? plan.root,
              service: String(session.service),
              mountKey: session.mountKey,
              image: windowsSyncImage,
              owner: permissions.owner,
              group: permissions.group,
            },
            { removeVolume: true },
          );
        }
      }),
    },
  };
};
