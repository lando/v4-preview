import { mapFailures } from "@lando/sdk/command-result";
import { ProxyApplyError, ProxyError, ProxySetupError } from "@lando/sdk/errors";
import { RouterService, type RouterServiceShape } from "@lando/sdk/services";
import { Effect, Ref, Semaphore } from "effect";

/** Keep provider bootstrap independent of global storage until routing is used. */
export const deferredRouter = Effect.fnUntraced(function* (
  identity: Pick<RouterServiceShape, "id" | "capabilities">,
  construct: Effect.Effect<RouterServiceShape, ProxyError>,
) {
  const current = yield* Ref.make<RouterServiceShape | undefined>(undefined);
  const construction = yield* Semaphore.make(1);
  const resolve = construction.withPermits(1)(
    Effect.gen(function* () {
      const cached = yield* Ref.get(current);
      if (cached !== undefined) return cached;
      const router = yield* construct;
      yield* Ref.set(current, router);
      return router;
    }),
  );
  const forSetup = resolve.pipe(
    mapFailures(
      (cause) =>
        new ProxySetupError({
          proxyId: identity.id,
          message: cause.message,
          remediation: cause.remediation,
          cause,
        }),
    ),
  );
  return RouterService.of({
    ...identity,
    portSelection: Effect.flatMap(resolve, (router) => router.portSelection ?? Effect.succeed(undefined)),
    prepare: (config) => Effect.flatMap(forSetup, (router) => router.prepare?.(config) ?? Effect.void),
    planHostChanges: (config) =>
      Effect.flatMap(resolve, (router) => router.planHostChanges?.(config) ?? Effect.succeed([])),
    setup: (config, options) => Effect.flatMap(forSetup, (router) => router.setup(config, options)),
    revalidateStartup: Effect.flatMap(resolve, (router) => router.revalidateStartup),
    routeAuthorities: (routes) =>
      Effect.flatMap(
        resolve,
        (router) =>
          router.routeAuthorities?.(routes) ??
          Effect.fail(
            new ProxyError({
              proxyId: identity.id,
              message: "The router cannot report its route authorities.",
              remediation: "Select a router that reports its public authorities.",
            }),
          ),
      ),
    applyRoutes: (routes, app) =>
      resolve.pipe(
        mapFailures(
          (cause) =>
            new ProxyApplyError({
              proxyId: identity.id,
              app: String(app.id),
              message: cause.message,
              remediation: cause.remediation,
              cause,
            }),
        ),
        Effect.flatMap((router) => router.applyRoutes(routes, app)),
      ),
    removeRoutes: (app) => Effect.flatMap(resolve, (router) => router.removeRoutes(app)),
    removeRouteFiles: (app) =>
      Effect.flatMap(
        resolve,
        (router) =>
          router.removeRouteFiles?.(app) ??
          Effect.fail(
            new ProxyError({
              proxyId: identity.id,
              message: "The router cannot remove persisted route files without reloading.",
              remediation: "Install a version of the router that supports host-only withdrawal, then retry.",
            }),
          ),
      ),
    reconcileAppNetworks: Effect.flatMap(
      resolve,
      (router) => router.reconcileAppNetworks ?? Effect.succeed(undefined),
    ),
    observeRoutes: (app, requested, previewConfig) =>
      Effect.flatMap(resolve, (router) => router.observeRoutes(app, requested, previewConfig)),
    status: Effect.flatMap(resolve, (router) => router.status),
    stop: Effect.flatMap(resolve, (router) => router.stop),
  });
});
