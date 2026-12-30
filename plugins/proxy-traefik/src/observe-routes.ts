import type { AppRouteOwner, ProxyConfig, RouteEvidence, RoutePlan } from "@lando/sdk/schema";
import { Effect } from "effect";
import { observeLiveRoutes } from "./live-route-snapshot.ts";
import { readOwnedBackendTransports } from "./owned-backend-transports.ts";
import { canPreviewPorts, readAcquisitionState } from "./port-acquisition-state.ts";
import { defaultDomainFile } from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { matchesLiveRoute } from "./route-evidence-match.ts";
import { routeReloadSnapshot, servedSnapshotValues } from "./route-reload-snapshot.ts";
import { isAcknowledged, routeReloadDigest } from "./route-reload-state.ts";
import { authoritiesFor, routeSchemes } from "./routing.ts";
import { normalizeDefaultDomain } from "./tls.ts";

export const observeRoutes = Effect.fn("TraefikRouter.observeRoutes")(function* (
  dependencies: TraefikProxyDependencies,
  owner: AppRouteOwner,
  requestedRoutes: ReadonlyArray<RoutePlan>,
  previewConfig?: ProxyConfig,
): Effect.fn.Return<RouteEvidence> {
  const acquisition = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  const ports =
    acquisition === undefined ? undefined : { http: acquisition.httpPort, https: acquisition.httpsPort };
  const configuredAuthorities = ports === undefined ? [] : authoritiesFor(requestedRoutes, ports);
  const unknown: RouteEvidence = { configuredAuthorities, observation: { status: "unknown" } };
  if (requestedRoutes.length === 0) return { configuredAuthorities, observation: { status: "missing" } };
  if (ports === undefined || acquisition === undefined) return unknown;
  if (previewConfig !== undefined && !(yield* canPreviewPorts(dependencies, acquisition, previewConfig)))
    return unknown;
  // Prove ingress on the same ports we report as configured.
  const observed = yield* observeLiveRoutes(
    dependencies,
    acquisition,
    requestedRoutes.flatMap(routeSchemes),
    previewConfig === undefined ? [] : "preview",
  ).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (observed === undefined) return unknown;
  const references = yield* readOwnedBackendTransports(dependencies, owner, requestedRoutes).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (references === undefined) return unknown;
  const matches = requestedRoutes.flatMap((route, index) =>
    routeSchemes(route).map((scheme) => ({
      matched: matchesLiveRoute(observed.snapshot, owner, {
        route,
        scheme,
        serversTransport: references[index] === undefined ? undefined : `${references[index]}@file`,
      }),
      publication: { route, authority: { hostname: route.hostname, scheme, port: ports[scheme] } },
    })),
  );
  if (matches.some(({ matched }) => matched === undefined)) return unknown;
  const publications = matches.flatMap(({ matched, publication }) => (matched ? [publication] : []));
  return {
    configuredAuthorities,
    ...(previewConfig === undefined ? {} : { previewPortsStable: true as const }),
    observation: publications.length === 0 ? { status: "missing" } : { status: "present", publications },
  };
});

export const makeRouteObserver = (
  dependencies: TraefikProxyDependencies,
  pendingReload: ReadonlySet<string>,
) =>
  Effect.fn("TraefikRouter.observeRouteEvidence")(function* (
    owner: AppRouteOwner,
    requestedRoutes: ReadonlyArray<RoutePlan>,
    previewConfig?: ProxyConfig,
  ) {
    const evidence = yield* observeRoutes(dependencies, owner, requestedRoutes, previewConfig);
    if (dependencies.paths.platform !== "win32" || evidence.observation.status !== "present") return evidence;
    const unknown: RouteEvidence = {
      configuredAuthorities: evidence.configuredAuthorities,
      observation: { status: "unknown" },
    };
    const stateStore = dependencies.stateStore;
    if (pendingReload.has(owner.ownerKey)) return unknown;
    const acknowledged = yield* Effect.gen(function* () {
      const domain = yield* dependencies.fileSystem.readText(defaultDomainFile(dependencies.paths));
      const snapshot = yield* routeReloadSnapshot(dependencies, owner, normalizeDefaultDomain(domain));
      return yield* isAcknowledged(
        stateStore,
        owner.ownerKey,
        routeReloadDigest(servedSnapshotValues(snapshot)),
      );
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    return acknowledged ? evidence : unknown;
  });
