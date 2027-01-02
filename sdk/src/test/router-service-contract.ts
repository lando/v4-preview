import { Effect, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import {
  AppId,
  type AppRouteOwner,
  type ProxyApplyResult,
  RouteEvidence,
  type RoutePlan,
  RouterPortSelection,
  ServiceName,
} from "../schema/index.ts";
import type { RouterServiceShape } from "../services/index.ts";
import { ContractFailure } from "./_shared.ts";

const failure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({ message: `RouterService contract failed: ${assertion}`, assertion, details });

const requireContract = (
  condition: boolean,
  assertion: string,
  details?: unknown,
): Effect.Effect<void, ContractFailure> =>
  condition ? Effect.void : Effect.fail(failure(assertion, details));

export interface RouterServiceContractHarness {
  readonly service: RouterServiceShape;
  readonly readRoutes: (owner: AppRouteOwner) => Effect.Effect<ReadonlyArray<RoutePlan>>;
}

const contractRoutes = (): ReadonlyArray<RoutePlan> => [
  {
    hostname: "*.contract-test-app.lndo.site",
    priority: 2,
    scheme: "both",
    service: ServiceName.make("web"),
    pathPrefix: "/api",
    backend: { service: ServiceName.make("web"), protocol: "http", port: 8088 },
  },
  {
    hostname: "secure.contract-test-app.lndo.site",
    priority: 3,
    scheme: "https",
    service: ServiceName.make("secure"),
    backend: { service: ServiceName.make("secure"), protocol: "https", port: 9443 },
  },
];

export const runRouterServiceContractSuite = Effect.fnUntraced(function* (
  harness: RouterServiceContractHarness,
): Effect.fn.Return<void, ContractFailure> {
  const proxy = harness.service;
  yield* requireContract(typeof proxy.id === "string" && proxy.id.length > 0, "id is non-empty", proxy.id);
  if (proxy.prepare !== undefined) {
    yield* proxy
      .prepare({ defaultDomain: "lndo.site" })
      .pipe(mapFailures((cause) => failure("prepare resolves before setup", cause)));
  }
  yield* Effect.scoped(proxy.setup({ defaultDomain: "lndo.site" })).pipe(
    mapFailures((cause) => failure("setup resolves", cause)),
  );
  if (proxy.prepare !== undefined) {
    yield* proxy
      .prepare({ defaultDomain: "lndo.site" })
      .pipe(mapFailures((cause) => failure("prepare resolves before setup", cause)));
  }
  yield* Effect.scoped(proxy.setup({ defaultDomain: "lndo.site" })).pipe(
    mapFailures((cause) => failure("setup is idempotent", cause)),
  );
  if (proxy.portSelection !== undefined) {
    const selection = yield* proxy.portSelection.pipe(
      mapFailures((cause) => failure("portSelection resolves", cause)),
    );
    if (!Schema.is(RouterPortSelection)(selection)) {
      return yield* failure("setup records a valid port selection", selection);
    }
    for (const scheme of [selection.http, selection.https]) {
      yield* requireContract(
        (scheme.port !== scheme.preferredPort) === (scheme.fallbackReason !== undefined),
        "only ports that differ from the preferred ports report fallback reasons",
        scheme,
      );
    }
  }
  yield* proxy.revalidateStartup.pipe(mapFailures((cause) => failure("revalidateStartup resolves", cause)));
  yield* proxy.revalidateStartup.pipe(
    mapFailures((cause) => failure("revalidateStartup is idempotent", cause)),
  );
  yield* requireContract(proxy.capabilities.wildcardHostnames, "declares wildcard hostname support");
  yield* requireContract(proxy.capabilities.tls, "declares TLS intent support");
  yield* requireContract(proxy.capabilities.pathPrefixes, "declares path-prefix support");

  const owner: AppRouteOwner = { id: AppId.make("contract-test-app"), ownerKey: "c".repeat(64) };
  const routes = contractRoutes();
  const beforeObservation = yield* harness.readRoutes(owner);
  const evidence = yield* proxy
    .observeRoutes(owner, routes)
    .pipe(mapFailures((cause) => failure("read-only route observation resolves", cause)));
  yield* requireContract(
    Schema.is(RouteEvidence)(evidence),
    "observation returns explicit route evidence",
    evidence,
  );
  yield* requireContract(
    JSON.stringify(yield* harness.readRoutes(owner)) === JSON.stringify(beforeObservation),
    "observation does not configure requested routes",
  );
  const preview = yield* proxy
    .routeAuthorities?.(routes)
    .pipe(mapFailures((cause) => failure("routeAuthorities resolves", cause))) ?? Effect.succeed(undefined);
  const result = yield* proxy
    .applyRoutes(routes, owner)
    .pipe(mapFailures((cause) => failure("applyRoutes resolves", cause)));
  yield* requireContract(result.app === owner.id, "apply result identifies the owner app id", result);
  yield* requireContract(result.appliedRoutes.length === 2, "apply result reports every route", result);
  if (preview !== undefined)
    yield* requireContract(
      JSON.stringify(preview) === JSON.stringify(result.authorities),
      "preview and publication report the same external authorities",
      { preview, published: result.authorities },
    );
  yield* requireContract(
    result.authorities.some((authority) => authority.scheme === "https" && authority.port !== 80),
    "apply result reports proxy-selected external authorities",
    result,
  );

  const applied = yield* harness.readRoutes(owner);
  yield* requireContract(
    applied[0]?.backend.port === 8088 && applied[1]?.backend.protocol === "https",
    "preserves named non-80 and HTTPS backends",
    applied,
  );

  const replacementResult = yield* proxy
    .applyRoutes(routes.slice(1), owner)
    .pipe(mapFailures((cause) => failure("re-apply resolves", cause)));
  const reconciled = yield* harness.readRoutes(owner);
  yield* requireContract(
    replacementResult.appliedRoutes.length === 1 && reconciled.length === 1,
    "re-apply removes stale routes",
    { replacementResult, reconciled },
  );

  const status = yield* proxy.status.pipe(mapFailures((cause) => failure("status resolves", cause)));
  yield* requireContract(status.state === "running", "status reports running after setup", status);
  yield* proxy.stop.pipe(mapFailures((cause) => failure("stop resolves", cause)));
  const stopped = yield* proxy.status.pipe(
    mapFailures((cause) => failure("status resolves after stop", cause)),
  );
  yield* requireContract(
    stopped.state === "stopped" && stopped.configuredApps.length === 0,
    "stop durably removes configured routing without requiring process-local state",
    stopped,
  );
  yield* requireContract((yield* harness.readRoutes(owner)).length === 0, "stop clears routes");
  yield* proxy.removeRoutes(owner).pipe(mapFailures((cause) => failure("removeRoutes resolves", cause)));
  yield* proxy.removeRoutes(owner).pipe(mapFailures((cause) => failure("removeRoutes is idempotent", cause)));
  yield* requireContract((yield* harness.readRoutes(owner)).length === 0, "removeRoutes clears routes");
});

export const makeRouterServiceContractSuite = runRouterServiceContractSuite;

const testAuthorities = (routes: ReadonlyArray<RoutePlan>) =>
  routes.flatMap((route) =>
    (route.scheme === "both" ? (["http", "https"] as const) : [route.scheme]).map((scheme) => ({
      scheme,
      hostname: route.hostname,
      port: scheme === "https" ? 38443 : 38080,
    })),
  );

export const makeTestRouterService = (): RouterServiceShape & {
  readonly routesByOwner: ReadonlyMap<string, ReadonlyArray<RoutePlan>>;
  readonly readRoutes: (owner: AppRouteOwner) => Effect.Effect<ReadonlyArray<RoutePlan>>;
} => {
  const routesByOwner = new Map<string, ReadonlyArray<RoutePlan>>();
  const ownersByKey = new Map<string, AppRouteOwner>();
  let running = false;
  let observed = false;
  const removeRouteFiles = (owner: AppRouteOwner) =>
    Effect.sync(() => {
      routesByOwner.delete(owner.ownerKey);
      ownersByKey.delete(owner.ownerKey);
    });
  return {
    id: "test",
    capabilities: { wildcardHostnames: true, tls: true, pathPrefixes: true },
    prepare: () => Effect.void,
    routeAuthorities: (routes) => Effect.succeed(testAuthorities(routes)),
    setup: () =>
      Effect.sync(() => {
        running = true;
        observed = true;
      }),
    revalidateStartup: Effect.void,
    applyRoutes: (routes, owner) =>
      Effect.sync((): ProxyApplyResult => {
        routesByOwner.set(owner.ownerKey, routes);
        ownersByKey.set(owner.ownerKey, owner);
        return { app: owner.id, appliedRoutes: routes, authorities: testAuthorities(routes) };
      }),
    removeRoutes: removeRouteFiles,
    removeRouteFiles,
    observeRoutes: (owner, requestedRoutes) =>
      Effect.sync((): RouteEvidence => {
        const configured = routesByOwner.get(owner.ownerKey) ?? [];
        const publications = configured
          .filter((route) =>
            requestedRoutes.some(
              (requested) =>
                requested.hostname === route.hostname &&
                requested.scheme === route.scheme &&
                requested.service === route.service &&
                requested.pathPrefix === route.pathPrefix &&
                requested.priority === route.priority &&
                requested.backend.service === route.backend.service &&
                requested.backend.protocol === route.backend.protocol &&
                requested.backend.port === route.backend.port &&
                requested.backend.host === route.backend.host,
            ),
          )
          .flatMap((route) =>
            (route.scheme === "both" ? (["http", "https"] as const) : [route.scheme]).map((scheme) => ({
              route,
              authority: { scheme, hostname: route.hostname, port: scheme === "https" ? 38443 : 38080 },
            })),
          );
        return {
          configuredAuthorities: testAuthorities(configured),
          observation: observed
            ? running && publications.length > 0
              ? { status: "present", publications }
              : { status: "missing" }
            : { status: "unknown" },
        };
      }),
    status: Effect.sync(() => ({
      state: running ? ("running" as const) : ("stopped" as const),
      authorities: [],
      configuredApps: [...ownersByKey.values()].map((entry) => entry.id),
    })),
    stop: Effect.sync(() => {
      running = false;
      observed = true;
      routesByOwner.clear();
      ownersByKey.clear();
    }),
    readRoutes: (owner) => Effect.succeed(routesByOwner.get(owner.ownerKey) ?? []),
    routesByOwner,
  };
};

export const TestRouterService = makeTestRouterService();
