import { RequestPolicy } from "@lando/http-client";
import { NetworkTrust } from "@lando/http-client/network-trust";
import { PortNumber, ServiceName } from "@lando/sdk/schema";
import { Effect, Option } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { observeRouterPorts } from "./port-acquisition-ownership.ts";
import type { AcquisitionState } from "./port-acquisition-state.ts";
import { defaultDomainFile, defaultIssuerFile } from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { type RouteSnapshot, decodeRouteSnapshot } from "./route-evidence-match.ts";
import { advertisedRouterBindAddress, routerProbeHost } from "./router-bind-address.ts";
import { normalizeDefaultDomain } from "./tls.ts";

type IngressScheme = "http" | "https";

/** One attempt's graph plus the acquisition and global ownership answer it was read under. */
export type LiveRouteObservation = {
  readonly acquisition: AcquisitionState;
  readonly owned: ReadonlyArray<number>;
  readonly snapshot: RouteSnapshot;
};

// Shared acquisition below the Windows acknowledgement gate. Each attempt owns
// its HTTP resources; the decoded graph, acquisition, and ownership answer escape
// the request scope together, so later checks read one consistent observation.
// `ownedSchemes` widens the attempt's single ownership query for those checks.
export const observeLiveRoutes = Effect.fn("TraefikRouter.observeLiveRoutes")(
  function* (
    dependencies: TraefikProxyDependencies,
    acquisition: AcquisitionState | undefined,
    ingressSchemes: ReadonlyArray<IngressScheme>,
    ownedSchemes: ReadonlyArray<IngressScheme> | "preview" = [],
  ) {
    if (acquisition === undefined || dependencies.httpClient === undefined) return undefined;
    const ports = { http: acquisition.httpPort, https: acquisition.httpsPort };
    const http = HttpClient.withScope(dependencies.httpClient);
    const requestPolicy = yield* RequestPolicy;
    const host = routerProbeHost(advertisedRouterBindAddress(acquisition));
    const physical = {
      http: acquisition.bindHttpPort ?? ports.http,
      https: acquisition.bindHttpsPort ?? ports.https,
    };
    const domain = normalizeDefaultDomain(
      yield* dependencies.fileSystem.readText(defaultDomainFile(dependencies.paths)),
    );
    const request = (scheme: "http" | "https", path: string) => {
      const url = new URL(`${scheme}://traefik.${domain}:${ports[scheme]}${path}`);
      const response = http.execute(HttpClientRequest.get(url.href)).pipe(
        Effect.provideService(RequestPolicy, {
          ...requestPolicy,
          // Caller deadlines (5s observe, 30s acceptance probe) govern; an
          // ambient stall override must not preempt or extend them.
          headersTimeoutMs: false,
          bodyIdleTimeoutMs: false,
          redirect: "manual",
          connectionTarget: { address: host, origin: url.origin },
        }),
      );
      if (scheme === "http") return response;
      return dependencies.fileSystem.readText(defaultIssuerFile(dependencies.paths, domain)).pipe(
        Effect.flatMap((issuer) =>
          response.pipe(
            Effect.provideService(NetworkTrust, {
              proxy: { noProxy: [] },
              caPems: [issuer],
              trustHost: false,
            }),
          ),
        ),
      );
    };
    const schemes = [...new Set(ingressSchemes)];
    let owned: readonly number[];
    if (ownedSchemes === "preview") {
      // Startup reuses the pair together at this address, even for a single-scheme route.
      const pair = [physical.http, physical.https];
      const observe = observeRouterPorts(dependencies, pair, acquisition.fingerprint.bindAddress);
      if (observe === undefined) return undefined;
      owned = (yield* observe).running;
      if (!pair.every((port) => owned.includes(port))) return undefined;
    } else {
      const ownershipPorts = new Set([
        physical.http,
        ...[...schemes, ...ownedSchemes].map((scheme) => physical[scheme]),
      ]);
      if (dependencies.globalApp.ownedPublishPorts === undefined) return undefined;
      owned = yield* dependencies.globalApp.ownedPublishPorts(
        ServiceName.make("traefik"),
        [...ownershipPorts].map((port) => PortNumber.make(port)),
      );
      if (!owned.includes(physical.http)) return undefined;
    }
    const ingress = yield* Effect.forEach(schemes, (scheme) =>
      Effect.gen(function* () {
        if (!owned.includes(physical[scheme])) return false;
        if (dependencies.probeForward !== undefined) {
          return (yield* dependencies.probeForward(host, ports[scheme], scheme)).kind === "success";
        }
        return yield* request(scheme, "/").pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      }),
    );
    if (ingress.some((proven) => !proven)) return undefined;
    const response = yield* request("http", "/api/rawdata");
    if (response.status !== 200 || !response.headers["content-type"]?.includes("application/json"))
      return undefined;
    // JSON decoder errors must never carry raw API fragments into telemetry.
    const snapshot = Option.getOrUndefined(decodeRouteSnapshot(yield* response.text));
    return snapshot === undefined ? undefined : { acquisition, owned, snapshot };
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.catch(() => Effect.succeed(undefined)),
    ),
);
