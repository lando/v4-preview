import { RouterPortsExhausted } from "@lando/sdk/errors";
import type { HostChangeApplier } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { enrichRouterPortsExhausted } from "./exhausted-port-holders.ts";
import { LOOPBACK_FORWARDER_CHANGE, usesDefaultForwarderPorts } from "./loopback-forwarder-plan.ts";
import { configureLoopbackForwarder, reuseLoopbackForwarder } from "./loopback-forwarder-setup.ts";
import type { AcquisitionDecision, EngineVerdict } from "./port-acquisition.ts";
import { pinDiffers, pinMismatch, resolveTryLists } from "./port-acquisition-helpers.ts";
import type { AcquisitionNotice } from "./port-acquisition-notices.ts";
import { persistPortAcquisition, readAcquisitionState } from "./port-acquisition-state.ts";
import { type HelperPolicy, verifyServingHelper } from "./port-helper-policy.ts";
import type { PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";
import { tryRouterPublication } from "./try-router-publication.ts";

export const serveRouterPorts = Effect.fn("TraefikRouter.servePorts")(function* (
  dependencies: TraefikProxyDependencies,
  options: {
    readonly rescan: boolean;
    readonly engine: PublishEngine | undefined;
    readonly prepareConfig: Effect.Effect<void, unknown>;
    readonly helperPolicy: HelperPolicy;
    readonly forwarderApproval?: HostChangeApplier;
  },
) {
  const { engine, rescan, helperPolicy, forwarderApproval: approval } = options;
  if (helperPolicy === "retain") {
    const state = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
    const serving = yield* verifyServingHelper(dependencies, state);
    if (serving !== undefined) {
      const pin = dependencies.routerPin;
      if (pin !== undefined && pinDiffers(serving, pin)) {
        return yield* Effect.fail(pinMismatch(serving, pin, "running"));
      }
      yield* options.prepareConfig;
      return { ...serving, notices: [] };
    }
  }
  const { loopbackForwarder: host, paths } = dependencies;
  const mac =
    helperPolicy === "enabled" &&
    paths.platform === "darwin" &&
    paths.userDataRoot !== undefined &&
    host !== undefined &&
    usesDefaultForwarderPorts(resolveTryLists(dependencies))
      ? { dependencies, host, root: paths.userDataRoot }
      : undefined;
  const previous =
    mac === undefined ? undefined : yield* readAcquisitionState(dependencies.fileSystem, paths);
  if (mac !== undefined) {
    const serving = yield* reuseLoopbackForwarder(dependencies, { ...mac, state: previous });
    yield* options.prepareConfig;
    if (serving !== undefined) return serving;
  }
  const reconsiderPreferred =
    mac !== undefined &&
    engine?.rootless === false &&
    approval?.approved(LOOPBACK_FORWARDER_CHANGE) !== undefined;
  // Every failed publication excludes at least one port for this invocation only.
  const verdicts = new Map<number, EngineVerdict>();
  let forwarderPending = mac;
  let forwarderNotices: readonly AcquisitionNotice[] = [];
  while (true) {
    const acquisition = yield* persistPortAcquisition(dependencies, {
      ...(engine === undefined ? {} : { engine }),
      rescan: rescan || reconsiderPreferred || verdicts.size > 0,
      verdicts,
      useHelper: helperPolicy === "enabled",
    }).pipe(Effect.result);
    const decision = Result.isSuccess(acquisition) ? acquisition.success : undefined;
    if (mac === undefined && verdicts.size === 0 && decision !== undefined) yield* options.prepareConfig;

    let routerServing = decision?.routerServing === true;
    let forwarderFallback: AcquisitionDecision | undefined;
    if (
      forwarderPending !== undefined &&
      (decision?.mode === "fallback" ||
        (Result.isFailure(acquisition) && acquisition.failure instanceof RouterPortsExhausted))
    ) {
      const forwarder = forwarderPending;
      forwarderPending = undefined;
      const { decision: fallback, reuseSafe } = yield* configureLoopbackForwarder({
        ...forwarder,
        previous,
        ...(decision === undefined ? {} : { fallback: decision }),
        ...(engine === undefined ? {} : { engine }),
        ...(approval === undefined ? {} : { approval }),
        verdicts,
      });
      if (fallback?.mode === "socket-helper") return fallback;
      forwarderNotices = fallback?.notices.filter(({ kind }) => kind === "helper") ?? [];
      if (decision?.publishPorts.some((port) => verdicts.has(port))) continue;
      // The forwarder may have displaced a previously running pair even after restoring its state file.
      routerServing = reuseSafe && routerServing;
      forwarderFallback = fallback ?? decision;
    }
    if (Result.isFailure(acquisition)) {
      const failure =
        acquisition.failure instanceof RouterPortsExhausted
          ? yield* enrichRouterPortsExhausted(
              dependencies,
              acquisition.failure,
              engine === undefined ? {} : { engine },
            )
          : acquisition.failure;
      return yield* Effect.fail(failure);
    }
    if (routerServing || (yield* tryRouterPublication(dependencies, acquisition.success, verdicts))) {
      return (
        forwarderFallback ?? {
          ...acquisition.success,
          notices: [...forwarderNotices, ...acquisition.success.notices],
        }
      );
    }
  }
});
