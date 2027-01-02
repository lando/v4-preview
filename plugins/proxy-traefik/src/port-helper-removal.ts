import { HostChangeContractError, HostChangeFailedError, HostChangeStaleError } from "@lando/sdk/errors";
import { commandWarningEvent } from "@lando/sdk/events";
import { EventService, type HostChangeApplier, type HostChangeProposal } from "@lando/sdk/services";
import { Context, DateTime, Effect, Option, Result } from "effect";
import { TRAEFIK_DIAGNOSTICS_ID } from "./diagnostics.ts";
import {
  REMOVE_LOOPBACK_FORWARDER,
  makeLoopbackForwarderHostMaintainer,
} from "./loopback-forwarder-host-maintainer.ts";
import { DESIRED_HTTPS_PORT, DESIRED_HTTP_PORT, describePortSelection } from "./port-acquisition.ts";
import { probeCurrent, resolveTryLists } from "./port-acquisition-helpers.ts";
import { observeRouterPorts } from "./port-acquisition-ownership.ts";
import { readAcquisitionState, writeAcquisitionState } from "./port-acquisition-record.ts";
import type { AcquisitionDecision, PortPair } from "./port-acquisition-types.ts";
import { helperStillMatches, verifyServingHelper } from "./port-helper-policy.ts";
import { advertisedPorts, waitForAdvertisedForward } from "./proxy-setup.ts";
import type { ProxyPaths, TraefikProxyDependencies } from "./proxy-types.ts";
import { REMOVE_SOCKET_HELPER, makeSocketProxyHostMaintainer } from "./socket-proxy-host-maintainer.ts";

const RETRY = "Run `lando setup` or `lando doctor --fix` to retry port helper cleanup.";
const VerifiedCutover = Context.Reference("@lando/proxy-traefik/VerifiedPortHelperCutover", {
  defaultValue: (): boolean => false,
});
const REMOVAL_IDS = {
  linux: REMOVE_SOCKET_HELPER,
  wsl: REMOVE_SOCKET_HELPER,
  darwin: REMOVE_LOOPBACK_FORWARDER,
  win32: undefined,
} as const satisfies Record<ProxyPaths["platform"], string | undefined>;

export const planPortHelperRemoval = Effect.fnUntraced(function* (
  dependencies: Pick<TraefikProxyDependencies, "paths" | "socketProxy" | "loopbackForwarder" | "stateStore">,
): Effect.fn.Return<readonly HostChangeProposal[]> {
  const { paths, socketProxy, loopbackForwarder, stateStore } = dependencies;
  const { platform } = paths;
  const userDataRoot = paths.userDataRoot ?? socketProxy?.userDataRoot;
  if (userDataRoot === undefined || platform === "win32") return [];
  const uninstall =
    platform === "darwin"
      ? loopbackForwarder === undefined
        ? undefined
        : makeLoopbackForwarderHostMaintainer(() => loopbackForwarder).uninstall
      : makeSocketProxyHostMaintainer(socketProxy === undefined ? {} : { access: socketProxy }).uninstall;
  if (uninstall === undefined) return [];

  const input = { platform, userDataRoot, receipts: [], stateStore };
  const [step] = yield* uninstall.plan(input);
  const removal = step?.change;
  if (step?.status !== "owned" || removal === undefined) return [];
  return [
    {
      change: {
        ...removal,
        reason: `${removal.reason} Port helper cleanup remains pending until you approve removal.`,
        // The raw uninstall step does not verify a no-helper publication.
        manual: "lando setup",
      },
      apply: Effect.fnUntraced(function* (run) {
        if (!(yield* VerifiedCutover)) {
          return yield* new HostChangeContractError({
            changeId: removal.id,
            owner: removal.owner,
            message: "Port helper removal requires a verified no-helper publication.",
            detail: "The router has not verified both replacement ports.",
            remediation: RETRY,
          });
        }
        const outcome = yield* uninstall.execute({ ...input, step, run });
        switch (outcome.outcome) {
          case "completed":
          case "skipped":
            return { changed: outcome.outcome === "completed" };
          case "manual":
            return yield* new HostChangeStaleError({
              changeId: removal.id,
              message: "The planned port helper removal could not be verified.",
              reason: "The port helper changed or its ownership could not be confirmed.",
              remediation: RETRY,
            });
          case "failed":
            return yield* new HostChangeFailedError({
              changeId: removal.id,
              message: "The port helper could not be removed.",
              remediation: RETRY,
            });
          default:
            return outcome satisfies never;
        }
      }),
    },
  ];
});

export const approvedPortHelperRemoval = (
  platform: ProxyPaths["platform"],
  hostChanges: HostChangeApplier | undefined,
) => {
  const id = REMOVAL_IDS[platform];
  return id === undefined || hostChanges?.approved(id) === undefined
    ? undefined
    : Effect.suspend(() => hostChanges.apply(id));
};

const publishCleanupPending = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  reason: string,
) {
  const events = dependencies.events ?? Option.getOrUndefined(yield* Effect.serviceOption(EventService));
  if (events === undefined) return;
  yield* events
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_ROUTER_HELPER_CLEANUP_PENDING",
          message: "Port helper cleanup is pending.",
          remediation: RETRY,
          context: { reason },
        },
        yield* DateTime.now,
      ),
    )
    .pipe(Effect.ignore);
});

/** The helper no longer occupies the preferred ports; describe the ports without reacquiring them. */
const recordNoHelperSelection = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  pair: PortPair,
) {
  const { fileSystem, paths } = dependencies;
  const prior = yield* readAcquisitionState(fileSystem, paths);
  const lists = resolveTryLists(dependencies);
  const { http, https } = yield* probeCurrent(dependencies, lists, { holders: "occupied" });
  const retainedRefusal = (scheme: "http" | "https", preferred: number | undefined) => {
    const reason = prior?.fallbackReasons?.[scheme];
    const helperPort = preferred === DESIRED_HTTP_PORT || preferred === DESIRED_HTTPS_PORT;
    return prior?.refusedBy?.[scheme] === "engine" &&
      reason !== undefined &&
      reason !== "retained" &&
      (!helperPort || reason === "permission-denied")
      ? { engineRefusal: reason }
      : {};
  };
  const decision = describePortSelection(
    { httpPort: pair.httpPort, httpsPort: pair.httpsPort },
    lists.fingerprint,
    {
      platform: paths.platform,
      http: { ...http, ...retainedRefusal("http", lists.httpTryList[0]) },
      https: { ...https, ...retainedRefusal("https", lists.httpsTryList[0]) },
    },
  );
  yield* writeAcquisitionState(fileSystem, paths, {
    ...decision,
    helperInstalled: false,
    socketsActive: false,
    ...(prior?.engine === undefined ? {} : { engine: prior.engine }),
    ...(prior?.appliedFingerprint === undefined ? {} : { appliedFingerprint: prior.appliedFingerprint }),
  });
  return decision;
});

export const cutoverPortHelper = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  options: {
    readonly select: Effect.Effect<AcquisitionDecision, unknown>;
    readonly remove: NonNullable<ReturnType<typeof approvedPortHelperRemoval>>;
  },
) {
  const { fileSystem, paths, globalApp } = dependencies;
  const state = yield* readAcquisitionState(fileSystem, paths);
  const serving = yield* verifyServingHelper(dependencies, state);
  const restore = Effect.gen(function* () {
    if (serving === undefined || !(yield* helperStillMatches(dependencies, serving))) return undefined;
    yield* writeAcquisitionState(fileSystem, paths, serving);
    yield* globalApp.ensureRunning(["traefik", TRAEFIK_DIAGNOSTICS_ID]);
    return { ...serving, notices: [] };
  });
  const candidate = yield* Effect.gen(function* () {
    const decision = yield* options.select;
    if (decision.mode !== "direct" && decision.mode !== "fallback") return { decision, ready: false };
    const ports = [decision.httpPort, decision.httpsPort];
    const observed = observeRouterPorts(dependencies, ports, decision.fingerprint.bindAddress);
    if (observed === undefined) return { decision, ready: false };
    const running: readonly number[] = (yield* observed).running;
    if (!ports.every((port) => running.includes(port))) return { decision, ready: false };
    const ready = yield* waitForAdvertisedForward(dependencies, advertisedPorts(decision));
    return { decision, ready };
  }).pipe(
    Effect.onInterrupt(() => restore.pipe(Effect.ignore)),
    Effect.result,
  );
  if (Result.isFailure(candidate) || !candidate.success.ready) {
    yield* publishCleanupPending(
      dependencies,
      Result.isFailure(candidate) ? "publication-failed" : "ports-unverified",
    );
    const restored = yield* restore;
    if (restored !== undefined) return restored;
    if (Result.isFailure(candidate)) return yield* Effect.fail(candidate.failure);
    return candidate.success.decision;
  }
  const removal = yield* Effect.result(options.remove.pipe(Effect.provideService(VerifiedCutover, true)));
  if (Result.isFailure(removal)) {
    yield* publishCleanupPending(
      dependencies,
      removal.failure._tag === "HostChangeStaleError" ? "stale" : "removal-failed",
    );
  } else if (removal.success.outcome === "applied" || removal.success.outcome === "already-satisfied") {
    return yield* recordNoHelperSelection(dependencies, candidate.success.decision);
  } else {
    yield* publishCleanupPending(dependencies, "skipped");
  }
  return (yield* restore) ?? candidate.success.decision;
});
