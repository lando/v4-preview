import { causePublishRefusal } from "@lando/sdk/command-result";
import { runProbe } from "@lando/sdk/probe";
import { Cause, Duration, Effect, Exit } from "effect";
import { TRAEFIK_DIAGNOSTICS_ID } from "./diagnostics.ts";
import {
  type AcquisitionFingerprint,
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  type EngineVerdict,
} from "./port-acquisition.ts";
import { probeTcpOpen } from "./port-acquisition-bind.ts";
import { sameAdvertisedPorts } from "./port-acquisition-helpers.ts";
import type { PortPair } from "./port-acquisition-types.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { routerProbeHost } from "./router-bind-address.ts";

export const ensureAdvertisedPorts = (
  dependencies: TraefikProxyDependencies,
  previous: PortPair | undefined,
  next: PortPair,
) =>
  sameAdvertisedPorts(previous, next)
    ? Effect.void
    : dependencies.globalApp.ensureRunning(["traefik", TRAEFIK_DIAGNOSTICS_ID]).pipe(Effect.asVoid);

export const tryRouterPublication = Effect.fn("TraefikRouter.tryPublication")(function* (
  dependencies: TraefikProxyDependencies,
  decision: {
    readonly fingerprint: AcquisitionFingerprint;
    readonly publishPorts: readonly number[];
    readonly speculative: readonly number[];
  },
  verdicts: Map<number, EngineVerdict>,
) {
  const started = yield* Effect.exit(
    dependencies.globalApp.ensureRunning(["traefik", TRAEFIK_DIAGNOSTICS_ID]),
  );
  if (Exit.isSuccess(started)) {
    const probe = dependencies.probeTcpOpen ?? probeTcpOpen;
    const unanswered = yield* Effect.filter(decision.speculative, (port) =>
      runProbe(
        {
          id: "proxy-traefik-engine-publication",
          policy: { maxAttempts: 20, delay: Duration.millis(50), timeout: Duration.seconds(5) },
          classify: { success: (open) => (open === true ? "green" : "yellow"), failure: () => "red" },
        },
        probe(routerProbeHost(decision.fingerprint.bindAddress), port),
      ).pipe(Effect.map((result) => result.outcome !== "green")),
    );
    for (const port of unanswered) verdicts.set(port, "unknown");
    return unanswered.length === 0;
  }

  const [failure, extra] = started.cause.reasons;
  if (failure === undefined || !Cause.isFailReason(failure) || extra !== undefined) {
    return yield* Effect.failCause(started.cause);
  }
  const refusal = causePublishRefusal(failure.error, "traefik");
  const refused = refusal?.hostPorts.filter((port) => decision.publishPorts.includes(port)) ?? [];
  if (refusal !== undefined && refused.length > 0) {
    for (const port of refused) verdicts.set(port, refusal.reason);
    const threshold = refusal.unprivilegedPortStart;
    if (threshold !== undefined) {
      for (const port of [
        ...decision.fingerprint.http,
        ...decision.fingerprint.https,
        ...DEFAULT_BACKEND_HTTP_TRY_LIST,
        ...DEFAULT_BACKEND_HTTPS_TRY_LIST,
      ]) {
        if (port < threshold) verdicts.set(port, "permission-denied");
      }
    }
  } else if (refusal === undefined && decision.speculative.length > 0) {
    for (const port of decision.speculative) verdicts.set(port, "unknown");
  } else {
    return yield* Effect.failCause(started.cause);
  }
  return false;
});
