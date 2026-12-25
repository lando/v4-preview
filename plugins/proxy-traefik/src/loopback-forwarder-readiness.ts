import { runProbe } from "@lando/sdk/probe";
import { Duration, Effect } from "effect";
import { FORWARDER_PORTS, FORWARDER_SCHEMES, type ForwarderHops } from "./loopback-forwarder-plist.ts";
import { probeHttp } from "./loopback-probe.ts";
import { observeRouterPorts, ownedRouterPorts } from "./port-acquisition-ownership.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";

export const checkForwarderResponse = (probe: TraefikProxyDependencies["probeForward"]) =>
  Effect.forEach(
    FORWARDER_SCHEMES,
    (scheme) =>
      probe === undefined
        ? Effect.promise(() =>
            probeHttp({
              port: FORWARDER_PORTS[scheme],
              role: scheme,
              timeoutMs: 500,
              expectHeader: ["x-lando-router", "no-route"],
            }),
          )
        : probe("127.0.0.1", FORWARDER_PORTS[scheme], scheme).pipe(
            Effect.map(({ kind }) => kind === "success"),
          ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((answers) => answers.every(Boolean)));

export const waitForForwarderResponse = (probe: TraefikProxyDependencies["probeForward"]) =>
  runProbe(
    {
      id: "macos-loopback-forwarder",
      policy: { maxAttempts: 21, timeout: Duration.seconds(5), delay: Duration.millis(250) },
      classify: { success: (answers) => (answers ? "green" : "yellow"), failure: () => "yellow" },
    },
    checkForwarderResponse(probe),
  ).pipe(Effect.map(({ outcome }) => outcome === "green"));

export const ownsForwarderHops = (dependencies: TraefikProxyDependencies, hops: ForwarderHops) => {
  const ports = [hops.http, hops.https];
  const observation = observeRouterPorts(dependencies, ports, "127.0.0.1");
  return observation === undefined
    ? Effect.map(ownedRouterPorts(dependencies, ports), (owned) => ports.every((port) => owned.has(port)))
    : Effect.map(observation, ({ running }) =>
        ports.every((port) => running.some((value) => value === port)),
      );
};
