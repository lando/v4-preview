import { Effect } from "effect";
import { checkForwarderResponse } from "./loopback-forwarder-readiness.ts";
import { matchingLoopbackForwarder } from "./loopback-forwarder-setup.ts";
import { probeForward } from "./port-acquisition-bind.ts";
import { observeRouterPorts } from "./port-acquisition-ownership.ts";
import type { AcquisitionState } from "./port-acquisition-record.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { isSocketProxyInstalled, readHelperHopTargets } from "./socket-proxy-install.ts";

const SOCKET_UNITS = ["lando-proxy-http.socket", "lando-proxy-https.socket"] as const;

export type HelperPolicy = "enabled" | "retain" | "bypass";
type HelperAcquisition = Extract<AcquisitionState, { readonly mode: "socket-helper" }>;

/** Check the live listener's identity and hops independently of Traefik's current publications. */
export const helperStillMatches = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  state: HelperAcquisition,
) {
  const { paths, loopbackForwarder, socketProxy } = dependencies;
  if (paths.platform === "darwin" && paths.userDataRoot !== undefined && loopbackForwarder !== undefined) {
    const hops = yield* matchingLoopbackForwarder({
      host: loopbackForwarder,
      root: paths.userDataRoot,
      state,
    });
    return hops !== undefined;
  }
  if ((paths.platform !== "linux" && paths.platform !== "wsl") || socketProxy === undefined) return false;
  if (!(yield* isSocketProxyInstalled(socketProxy))) return false;
  const hops = yield* readHelperHopTargets(socketProxy);
  if (hops?.httpTarget !== state.bindHttpPort || hops.httpsTarget !== state.bindHttpsPort) return false;
  const active = yield* Effect.forEach(SOCKET_UNITS, (unit) =>
    socketProxy.processRunner
      .run({ cmd: "systemctl", args: ["is-active", "--quiet", unit] })
      .pipe(Effect.match({ onSuccess: ({ exitCode }) => exitCode === 0, onFailure: () => false })),
  );
  return active.every(Boolean);
});

/** Opting out does not move a working owned listener until an explicit cutover. */
export const verifyServingHelper = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  state: AcquisitionState | undefined,
) {
  if (state?.mode !== "socket-helper" || !(yield* helperStillMatches(dependencies, state))) return undefined;
  const ports = [state.bindHttpPort, state.bindHttpsPort];
  const observation = observeRouterPorts(dependencies, ports, state.fingerprint.bindAddress);
  if (observation === undefined) return undefined;
  const running: readonly number[] = (yield* observation).running;
  if (!ports.every((port) => running.includes(port))) return undefined;
  if (dependencies.paths.platform === "darwin") {
    return (yield* checkForwarderResponse(dependencies.probeForward)) ? state : undefined;
  }
  const probe = dependencies.probeForward ?? dependencies.socketProxy?.probeForward ?? probeForward;
  const [http, https] = yield* Effect.all(
    [probe("127.0.0.1", state.httpPort, "http"), probe("127.0.0.1", state.httpsPort, "https")],
    { concurrency: "unbounded" },
  );
  return http.kind === "success" && https.kind === "success" ? state : undefined;
});
