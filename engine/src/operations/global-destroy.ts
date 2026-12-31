import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/placement";
import {
  recordGlobalResourceCleanup,
  recordGlobalRouteCleanup,
} from "@lando/engine/global-app/reconciliation";
import { executeGlobalTeardown, resolveGlobalTeardown } from "@lando/engine/operations/global-teardown";
import { TeardownProvider } from "@lando/engine/providers/app-placement";
import { DestroyAppOutcome, DestroyAppResult, ProviderId } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { leavesContainers, retireAppRecords } from "../lifecycle/app-records.ts";
import { routeOwnerFromGlobalTeardown } from "../lifecycle/route-owner.ts";
import { type RouteWithdrawal, withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { removeAppBuildOutput } from "../services/build-transcript-cleanup.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";

export interface GlobalDestroyOptions {
  readonly providerId?: ProviderId;
  /** Remove global service- and app-scoped data volumes; built images are released. */
  readonly volumes?: boolean;
  /** Remove global service- and app-scoped data volumes and built images. */
  readonly purge?: boolean;
}

export const GlobalDestroyResultSchema = Schema.Struct({
  skipped: DestroyAppResult.fields.skipped,
  app: DestroyAppResult.fields.app,
  outcome: DestroyAppOutcome,
  materialized: Schema.Boolean.annotate({
    description: "Whether the global app has a materialized Landofile.",
  }),
  servicesDestroyed: DestroyAppResult.fields.servicesDestroyed,
  dataVolumesRemoved: DestroyAppResult.fields.dataVolumesRemoved,
  cacheVolumesRemoved: DestroyAppResult.fields.cacheVolumesRemoved,
  shutdownObservations: DestroyAppResult.fields.shutdownObservations,
  builtImages: DestroyAppResult.fields.builtImages,
});

export type GlobalDestroyResult = typeof GlobalDestroyResultSchema.Type;

export type GlobalDestroyError =
  | Effect.Error<ReturnType<typeof resolveGlobalTeardown>>
  | Effect.Error<ReturnType<typeof executeGlobalTeardown>>
  | import("@lando/sdk/errors").ProxyError
  | import("@lando/sdk/errors").GlobalAppError;

export type GlobalDestroyServices =
  | GlobalMutationServices
  | Effect.Services<ReturnType<typeof resolveGlobalTeardown>>
  | Effect.Services<ReturnType<typeof executeGlobalTeardown>>
  | Effect.Services<ReturnType<typeof recordGlobalResourceCleanup>>;

export const globalDestroy = Effect.fn("GlobalDestroy.destroy")(function* (
  options: GlobalDestroyOptions = {},
): Effect.fn.Return<GlobalDestroyResult, GlobalDestroyError, GlobalDestroyServices> {
  return yield* withGlobalMutation(
    Effect.gen(function* () {
      const loaded = yield* resolveGlobalTeardown("destroy").pipe(
        Effect.provideService(TeardownProvider, options.providerId),
      );
      const owner =
        loaded.evidence.kind === "applied"
          ? BuildOwner.fromPlan(loaded.evidence.plan)
          : BuildOwner.root(loaded.paths.root);
      const providerId = String(loaded.provider.id);
      const removeBuildOutput = removeAppBuildOutput(owner, providerId, options.providerId, {
        images: options.purge === true ? "remove" : "release",
      });
      const volumes = options.purge === true || options.volumes === true;
      const routeOwner = routeOwnerFromGlobalTeardown(loaded);
      const retireRecords = retireAppRecords(
        routeOwner.ownerKey,
        options.providerId === undefined
          ? { kind: "app", roots: [loaded.paths.root], copiesOf: ProviderId.make(loaded.provider.id) }
          : { kind: "provider", providerId: options.providerId },
      );
      if (loaded.evidence.kind === "absent") {
        if (options.providerId === undefined) {
          const withdrawal = yield* withdrawOwnerRoutes(routeOwner);
          // A skipped withdrawal proves nothing, so route obligations stay pending.
          if (withdrawal.kind === "withdrawn") yield* recordGlobalRouteCleanup();
        }
        const builtImages = yield* removeBuildOutput;
        // A start that failed after certificate or private-mount preparation leaves only host-side records.
        yield* retireRecords;
        return {
          app: "global",
          outcome: "unchanged" as const,
          materialized: loaded.materialized,
          servicesDestroyed: [],
          dataVolumesRemoved: false,
          cacheVolumesRemoved: false,
          builtImages,
        };
      }

      const receipt: Effect.Success<ReturnType<typeof executeGlobalTeardown>> & {
        readonly routes?: RouteWithdrawal["kind"];
      } = yield* executeGlobalTeardown(loaded, {
        intent: "destroy",
        volumes,
        removeState: true,
        purge: options.purge === true,
      });
      const recordOnly = "recordOnly" in receipt && receipt.recordOnly;
      // Releasing build claims may sweep unrelated images on the connected store.
      const builtImages = recordOnly ? { removed: 0, released: 0, inUse: [] } : yield* removeBuildOutput;
      const skipped = "skipped" in receipt ? receipt.skipped : [];
      const containersRemain = leavesContainers(skipped);
      // Cleanup proof covers routes, so a skipped withdrawal leaves every obligation pending.
      if (options.providerId === undefined && receipt.routes === "withdrawn") {
        if (containersRemain) yield* recordGlobalRouteCleanup();
        else yield* recordGlobalResourceCleanup();
      }
      if (!recordOnly && !containersRemain) yield* retireRecords;

      return withShutdownObservations(
        {
          app: "global",
          outcome: receipt.changed ? ("destroyed" as const) : ("unchanged" as const),
          materialized: loaded.materialized,
          servicesDestroyed: receipt.services,
          dataVolumesRemoved: receipt.volumesRemoved.data > 0,
          cacheVolumesRemoved: receipt.volumesRemoved.cache > 0,
          builtImages,
          ...(skipped.length === 0 ? {} : { skipped }),
        },
        receipt.shutdownObservations,
      );
    }),
  );
});
