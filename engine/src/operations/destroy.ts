import { basename } from "node:path";
import { hasCapturedLandofile } from "@lando/landofile/app-resolution";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import type {
  DestroyAppOptions,
  DestroyAppResult,
  DestroyAppError as SdkDestroyAppError,
} from "@lando/sdk/app";
import {
  AppResolveError,
  type ComposeKeyRejectedError,
  type FileIoError,
  type FileNotFoundError,
  type FilePermissionError,
  type LandofileLoadExpressionError,
} from "@lando/sdk/errors";
import { type AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import {
  type AppPlanner,
  type DataMover,
  type EventService,
  type FileSystem,
  type LandofileService,
  type PathsService,
  RuntimeProviderRegistry,
  type StateStore,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import type { AppLifecycle } from "../app/lifecycle.ts";
import { type ResolvedAppTarget, resolveDesiredAppTarget } from "../landofile/app-resolution.ts";
import { retireAppRecords } from "../lifecycle/app-records.ts";
import { TeardownProvider, resolveAppPlacement } from "../providers/app-placement.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { removeAppBuildOutput } from "../services/build-transcript-cleanup.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import {
  type TeardownResolution,
  resolveTeardownResolution,
  teardownResolutionAt,
  validateResolvedAppTarget,
} from "./applied-state-target.ts";
import { runMissingTeardown, runRecordedTeardown, runTeardown } from "./destroy-execute.ts";
import { prepareDestroyOwners } from "./destroy-owners.ts";
import { ownedSnapshots, snapshotLeftoverRoots } from "./destroy-snapshots.ts";
import { workerRecordsForRoot } from "./missing-root-records.ts";

export type DestroyAppError = SdkDestroyAppError | ComposeKeyRejectedError | LandofileLoadExpressionError;
export type { DestroyAppOptions, DestroyAppResult } from "@lando/sdk/app";

type DestroyAppServices =
  | AppPlanner
  | DataMover
  | EventService
  | FileSystem
  | LandofileService
  | PathsService
  | PrivateFileAccessService
  | StateStore
  | RuntimeProviderRegistry;

export const destroyAppForTarget = Effect.fn("AppOperation.destroyForTarget")(
  function* (
    options: DestroyAppOptions | undefined,
    target: ResolvedAppTarget,
    managedScope?: AppLifecycle["destroyScope"],
  ): Effect.fn.Return<DestroyAppResult, SdkDestroyAppError, DestroyAppServices> {
    const explicit = options?.providerId;
    if (explicit !== undefined && target.plan.provider !== explicit)
      return yield* new AppResolveError({
        message: "The explicit provider differs from the app handle's applied provider.",
        reason: "mismatch",
        detail: "provider",
        remediation: `Run \`lando destroy --provider=${explicit} --keep-data\` from the app directory, or omit --keep-data to delete its named data volumes.`,
      });
    return yield* withAppMutationLock(
      target.app,
      Effect.gen(function* () {
        yield* validateResolvedAppTarget(target);
        const preparedOwners = yield* prepareDestroyOwners(target.root, { ...options, target });
        const registry = yield* RuntimeProviderRegistry;
        const scopedProvider = yield* TeardownProvider;
        const placement = yield* resolveAppPlacement(target.app, target.plan.provider, scopedProvider);
        const app = {
          ...target.app,
          id: placement.plan?.id ?? placement.superseded[0]?.id ?? target.app.id,
        };
        // A caller's plan must not turn a scoped inventory-only forget into planful native teardown.
        const resolution: TeardownResolution =
          scopedProvider === undefined && !hasCapturedLandofile(target)
            ? {
                kind: "applied",
                target,
                ownership: yield* registry
                  .resolveTeardownEvidence(target.root, app)
                  .pipe(
                    Effect.map((evidence) => (evidence.kind === "absent" ? [] : (evidence.ownership ?? []))),
                  ),
              }
            : yield* teardownResolutionAt(target.root, true, () => Effect.succeed(target), app);
        return yield* runTeardown(resolution, options ?? {}, {
          desired: Effect.succeed(target),
          preparedOwners,
          ...(managedScope === undefined ? {} : { managedOwner: { app: target.app, ...managedScope } }),
        });
      }),
    );
  },
  (effect, options?: DestroyAppOptions) =>
    options?.providerId === undefined
      ? effect
      : Effect.provideService(effect, TeardownProvider, options.providerId),
);

export const destroyApp = Effect.fn("AppOperation.destroy")(
  function* (
    options: DestroyAppOptions = {},
    target?: ResolvedAppTarget,
  ): Effect.fn.Return<DestroyAppResult, DestroyAppError, DestroyAppServices> {
    if (target !== undefined) return yield* destroyAppForTarget(options, target);
    const root = (yield* findAppRoot()) ?? (yield* discoveryCwd());
    return yield* withAppMutationLock(
      { kind: "user", id: root, root },
      Effect.gen(function* () {
        const preparedOwners = yield* prepareDestroyOwners(root, options);
        const resolution = yield* resolveTeardownResolution;
        // An explicit provider only tears down what that provider holds; it never falls back to the desired plan.
        const scopedProvider = yield* TeardownProvider;
        if (resolution.kind === "absent" && scopedProvider !== undefined) {
          const purgeRoots = options.purgeSnapshots === true ? [resolution.root] : [];
          if (
            (yield* ownedSnapshots(purgeRoots)).length > 0 ||
            (yield* snapshotLeftoverRoots(purgeRoots)).length > 0 ||
            (yield* workerRecordsForRoot(resolution.root)).some(
              (worker) => !worker.retained && worker.providerId === scopedProvider,
            )
          )
            return yield* runTeardown(resolution, options, {
              desired: Effect.succeed(undefined),
              preparedOwners,
              leftoversOnly: true,
            });
          yield* retireAppRecords(appIdentityKey("owner", resolution.root), {
            kind: "provider",
            providerId: scopedProvider,
          });
          const builtImages = yield* removeAppBuildOutput(
            BuildOwner.root(resolution.root),
            String(scopedProvider),
            String(scopedProvider),
            { images: options.purgeCaches === true ? "remove" : "release" },
          );
          return {
            app: basename(resolution.root),
            outcome: "unchanged" as const,
            servicesDestroyed: [],
            dataVolumesRemoved: false,
            cacheVolumesRemoved: false,
            snapshotsRemoved: 0,
            builtImages,
          };
        }
        return yield* runTeardown(resolution, options, {
          desired: resolveDesiredAppTarget("available", "existing"),
          preparedOwners,
        });
      }),
    );
  },
  (effect, options?: DestroyAppOptions, _target?: ResolvedAppTarget) =>
    options?.providerId === undefined
      ? effect
      : Effect.provideService(effect, TeardownProvider, options.providerId),
);

export const destroyAppAtRoot = Effect.fn("AppOperation.destroyAtRoot")(
  function* (
    root: string,
    options: DestroyAppOptions = {},
  ): Effect.fn.Return<
    DestroyAppResult,
    DestroyAppError | FileIoError | FileNotFoundError | FilePermissionError,
    DestroyAppServices | FileSystem
  > {
    return yield* runMissingTeardown(root, options);
  },
  (effect, _root: string, options?: DestroyAppOptions) =>
    options?.providerId === undefined
      ? effect
      : Effect.provideService(effect, TeardownProvider, options.providerId),
);

/**
 * Deletes everything a workspace's app owns except its snapshots. It goes by the recorded root, so a deleted
 * folder or a broken Landofile does not stop it, and it runs no Landofile events. The caller runs it once the
 * app is stopped and its file sync has drained.
 */
export const destroyWorkspaceAppAtRoot = Effect.fn("AppOperation.destroyWorkspaceAtRoot")(function* (
  root: AbsolutePath,
): Effect.fn.Return<DestroyAppResult, DestroyAppError, DestroyAppServices> {
  return yield* runRecordedTeardown(root, { volumes: true, yes: true });
});
