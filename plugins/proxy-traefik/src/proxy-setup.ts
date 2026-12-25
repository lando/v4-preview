import {
  AppPlacementError,
  GlobalAppError,
  ProxySetupError,
  RouterPortPinMismatch,
  RouterPortsExhausted,
  RouterWatcherError,
} from "@lando/sdk/errors";
import { MessageInfoEvent, commandWarningEvent } from "@lando/sdk/events";
import { runProbe } from "@lando/sdk/probe";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { DateTime, Duration, Effect } from "effect";
import { type AcquisitionDecision, probeForward } from "./port-acquisition.ts";
import type { HelperNotice } from "./port-acquisition-notices.ts";
import type { AcquisitionState } from "./port-acquisition-record.ts";
import { readAcquisitionState } from "./port-acquisition-state.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { advertisedRouterBindAddress, routerProbeHost } from "./router-bind-address.ts";
import type { AuthorityPorts } from "./routing.ts";

const TRAEFIK_PROXY_ID = "traefik";

export const mapSetupError = (
  cause: unknown,
):
  | AppPlacementError
  | ProxySetupError
  | RouterPortsExhausted
  | RouterPortPinMismatch
  | RouterWatcherError => {
  if (cause instanceof AppPlacementError) return cause;
  if (cause instanceof ProxySetupError) return cause;
  if (cause instanceof RouterPortsExhausted || cause instanceof RouterPortPinMismatch) {
    return cause;
  }
  if (cause instanceof RouterWatcherError) {
    return cause;
  }
  return new ProxySetupError({
    message: "Traefik ingress setup failed.",
    proxyId: TRAEFIK_PROXY_ID,
    remediation:
      cause instanceof GlobalAppError && cause.remediation !== undefined
        ? cause.remediation
        : "Resolve the reported failure, then run `lando setup`.",
    cause,
  });
};

export const advertisedPorts = (decision: AcquisitionDecision): AuthorityPorts => ({
  http: decision.httpPort,
  https: decision.httpsPort,
});

export const publishHelperWarning = Effect.fnUntraced(function* (
  dependencies: Pick<TraefikProxyDependencies, "events">,
  notice: HelperNotice,
  context: Readonly<Record<"httpPort" | "httpsPort", string>>,
) {
  const fromContext = yield* Effect.serviceOption(EventService);
  const events = dependencies.events ?? (fromContext._tag === "Some" ? fromContext.value : undefined);
  if (events === undefined) return;
  yield* events
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
          message: notice.message,
          ...(notice.remediation === undefined ? {} : { remediation: notice.remediation }),
          context: { ...context, reason: notice.reason },
        },
        yield* DateTime.now,
      ),
    )
    .pipe(Effect.ignore);
});

export const publishAcquisitionNotices = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  input: {
    readonly previous: AcquisitionState | undefined;
    readonly decision: AcquisitionDecision;
    readonly intent: "ensure" | "configure";
  },
) {
  const { previous, decision, intent } = input;
  const pairChanged =
    previous === undefined ||
    previous.mode !== decision.mode ||
    previous.httpPort !== decision.httpPort ||
    previous.httpsPort !== decision.httpsPort;
  // The event service admits an identical warning only once per command, even if
  // both prepare and setup discover it.
  const notices =
    intent === "configure" || pairChanged
      ? decision.notices
      : decision.notices.filter((notice) => notice.kind === "helper");
  if (notices.length === 0) return;
  const fromContext = yield* Effect.serviceOption(EventService);
  const events = dependencies.events ?? (fromContext._tag === "Some" ? fromContext.value : undefined);
  if (events === undefined) return;
  const context = { httpPort: String(decision.httpPort), httpsPort: String(decision.httpsPort) };
  for (const notice of notices) {
    const timestamp = yield* DateTime.now;
    switch (notice.kind) {
      case "info":
        yield* events.publish(MessageInfoEvent.make({ body: notice.message, timestamp })).pipe(Effect.ignore);
        break;
      case "occupied":
        yield* events
          .publish(
            commandWarningEvent(
              {
                code: "LANDO_ROUTER_PORT_OCCUPIED",
                message: notice.message,
                remediation: notice.remediation,
                context,
              } satisfies LandoCommandWarning,
              timestamp,
            ),
          )
          .pipe(Effect.ignore);
        break;
      case "helper":
        yield* publishHelperWarning({ events }, notice, context);
        break;
      default:
        return notice satisfies never;
    }
  }
});

export const waitForAdvertisedForward = Effect.fn("TraefikRouter.waitForAdvertisedForward")(function* (
  dependencies: Pick<TraefikProxyDependencies, "probeForward"> &
    Partial<Pick<TraefikProxyDependencies, "fileSystem" | "paths">>,
  advertised: AuthorityPorts,
) {
  const probe = dependencies.probeForward ?? probeForward;
  const state =
    dependencies.fileSystem === undefined || dependencies.paths === undefined
      ? undefined
      : yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  const host = routerProbeHost(advertisedRouterBindAddress(state ?? {}));
  const readiness = yield* runProbe(
    {
      id: "proxy-traefik-advertised-forward",
      // Rootless Traefik can take several seconds to bind after a restart. The 10-second deadline
      // ends the wait; 41 attempts at 250 ms only keep maxAttempts from ending it sooner.
      policy: { maxAttempts: 41, delay: Duration.millis(250), timeout: Duration.seconds(10) },
      classify: { success: (ready) => (ready === true ? "green" : "yellow"), failure: () => "yellow" },
    },
    Effect.all(
      [
        Effect.suspend(() => probe(host, advertised.http, "http")),
        Effect.suspend(() => probe(host, advertised.https, "https")),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([http, https]) => http.kind === "success" && https.kind === "success")),
  );
  return readiness.outcome === "green";
});

export const assertAdvertisedForward = Effect.fn("TraefikRouter.assertAdvertisedForward")(function* (
  dependencies: Parameters<typeof waitForAdvertisedForward>[0] & Pick<TraefikProxyDependencies, "events">,
  advertised: AuthorityPorts,
  context: "setup" | "revalidation" = "setup",
) {
  if (yield* waitForAdvertisedForward(dependencies, advertised)) return true;
  const remediation =
    context === "revalidation"
      ? "Read Traefik's startup log with `lando global:logs --service=traefik --tail=100` and check the published ports with `lando global:info`."
      : "Run `lando doctor`, then `lando global:restart`.";
  const fromContext = yield* Effect.serviceOption(EventService);
  const events = dependencies.events ?? (fromContext._tag === "Some" ? fromContext.value : undefined);
  if (events === undefined) return false;
  yield* events
    .publish(
      commandWarningEvent(
        {
          message: `At least one advertised proxy port did not answer HTTP (${String(advertised.http)}/${String(advertised.https)}).`,
          code: "LANDO_ROUTER_PORTS_UNANSWERED",
          remediation,
          context: {
            httpPort: String(advertised.http),
            httpsPort: String(advertised.https),
            check: context,
          },
        },
        DateTime.nowUnsafe(),
      ),
    )
    .pipe(Effect.catch(() => Effect.void));
  return false;
});
