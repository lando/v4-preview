import { observeTlsPeer } from "@lando/http-client/tls-peer";
import { LEAF_RENEWAL_MARGIN_MS, certificateIsCurrent } from "@lando/sdk/certificates";
import type { RoutePlan } from "@lando/sdk/schema";
import { Clock, Effect } from "effect";
import type { LiveRouteObservation } from "./live-route-snapshot.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { advertisedRouterBindAddress, routerProbeHost } from "./router-bind-address.ts";
import type { PreparedRouterTls } from "./tls.ts";

export type ServedTlsProof = {
  readonly domain: string;
  readonly tls: PreparedRouterTls;
};

export const proveServedTls = Effect.fn("TraefikRouter.proveServedTls")(function* (
  dependencies: TraefikProxyDependencies,
  routes: readonly RoutePlan[],
  preparation: ServedTlsProof,
  { acquisition, owned }: Pick<LiveRouteObservation, "acquisition" | "owned">,
) {
  const port = acquisition.httpsPort;
  if (!owned.includes(acquisition.bindHttpsPort ?? port)) return false;
  const address = routerProbeHost(advertisedRouterBindAddress(acquisition));
  const appNames = routes
    .filter((route) => route.scheme !== "http")
    .map((route) => route.hostname.toLowerCase().replace(/^[^.]+/, (label) => label.replaceAll("*", "x")));
  const names = [
    ...new Set([...appNames, preparation.domain, `traefik.${preparation.domain}`, `x.${preparation.domain}`]),
  ];
  const roots = [...new Set([preparation.tls.app.pair.root, preparation.tls.defaults.pair.root])];
  const results = yield* Effect.forEach(
    names,
    (hostname) =>
      Effect.gen(function* () {
        const certificate = yield* (dependencies.observeTlsPeer ?? observeTlsPeer)({
          hostname,
          port,
          address,
          caPems: roots,
        });
        const now = yield* Clock.currentTimeMillis;
        const root = appNames.includes(hostname)
          ? preparation.tls.app.pair.root
          : preparation.tls.defaults.pair.root;
        return certificateIsCurrent(certificate, {
          names: [hostname],
          root,
          now,
          renewalMarginMs: LEAF_RENEWAL_MARGIN_MS,
        });
      }).pipe(Effect.catch(() => Effect.succeed(false))),
    { concurrency: 4 },
  );
  return results.every(Boolean);
});
