import { volumeWitnessImage } from "@lando/container-runtime/data-plane";
import { libpodPullDialect } from "@lando/container-runtime/dialect";
import type { PodmanApiClient, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { pullImage as runtimePullImage } from "@lando/container-runtime/image-pull";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type ContainerDisposition,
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
  readonly podmanApi?: PodmanApiClient;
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
  const { platform, shouldManageRuntime, ctx, podmanApi, appliedPlanState, ensureEffect } = deps;
  const family = hostPlatformFamily(platform);
  if (family !== "win32" || appliedPlanState === undefined || podmanApi === undefined) {
    return { supportsPreparedVolume: false, operations: {} };
  }

  const windowsSyncImage = volumeWitnessImage.ref;
  const windowsSyncTargets =
    shouldManageRuntime && podmanApi.request !== undefined
      ? makeWindowsSyncTargetOperations(podmanApi, appliedPlanState, (image) =>
          runtimePullImage(podmanApi, image, {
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
        )
      : undefined;

  if (windowsSyncTargets === undefined) {
    return {
      supportsPreparedVolume: false,
      operations: {
        inspectAppliedFileSync: (plan: AppPlanBase) =>
          inspectAppliedFileSync(appliedPlanState, podmanApi, plan),
      },
    };
  }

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
        const specs = yield* resolveVerifiedSessions(plan, "quiesceRetainedFileSync", {
          unverified: "Retained sync plan cannot be verified.",
          unverifiedRemediation: "Restore the recorded app plan before retrying retained cleanup.",
          unsupportedUser: "Retained sync helper ownership has an unsupported service user.",
          unsupportedUserRemediation: "Restore the recorded numeric service user before retrying cleanup.",
        });
        const preparedVolumeNames: string[] = [];
        const targets = yield* Effect.forEach(specs, ({ session, permissions }) =>
          inspectWindowsSyncHelper(podmanApi, appliedPlanState, {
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
        const receipts = yield* quiesceRetainedWindowsSyncWriters(podmanApi, plan, targets, disposition);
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
        prepareRecordedWindowsSyncDisposal(podmanApi, appliedPlanState, ctx, app, targets),
      disposeFileSyncTargets: Effect.fn("LandoProvider.disposeFileSyncTargets")(function* (
        plan: AppPlanBase,
      ) {
        const owned = yield* resolveVerifiedSessions(plan, "disposeFileSyncTargets", {
          unverified: "The applied accelerated mount plan cannot be verified for cleanup.",
          unverifiedRemediation: "Restore the saved app plan before retrying sync cleanup.",
          unsupportedUser: "Saved sync helper ownership has an unsupported service user.",
          unsupportedUserRemediation: "Restore the applied numeric service user before retrying cleanup.",
        });
        for (const { session, permissions } of owned) {
          yield* removeWindowsSyncHelper(
            podmanApi,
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
