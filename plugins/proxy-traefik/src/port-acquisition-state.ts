import { RouterPortsExhausted } from "@lando/sdk/errors";
import { type ProxyConfig, routerPortPairIssues } from "@lando/sdk/schema";
import { Effect } from "effect";
import { hasOwnedForwarderPlist } from "./loopback-forwarder-host.ts";
import { usesDefaultForwarderPorts } from "./loopback-forwarder-plan.ts";
import { enrichOccupiedFallbackSelection } from "./occupied-port-peers.ts";
import {
  type AcquisitionDecision,
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  DESIRED_HTTPS_PORT,
  DESIRED_HTTP_PORT,
  type EngineVerdict,
  type SchemeProbe,
  chooseHelperBindPorts,
  describePortSelection,
  isOurSocketHelperHolder,
} from "./port-acquisition.ts";
import {
  type ProbedAcquisition,
  classifyOrFail,
  fingerprintsEqual,
  pinDiffers,
  pinMismatch,
  preferredEacces,
  probeCandidates,
  probeCurrent,
  resolveTryLists,
  stillOwnPersisted,
} from "./port-acquisition-helpers.ts";
import type { AcquisitionNotice, HelperNotice } from "./port-acquisition-notices.ts";
import {
  observeRouterPorts,
  ownedRouterPorts,
  reclaimRouterPorts,
  usableHelperHopTargets,
} from "./port-acquisition-ownership.ts";
import {
  type AcquisitionState,
  readAcquisitionState,
  writeAcquisitionState,
} from "./port-acquisition-record.ts";
import { withPortFailureReasons } from "./port-acquisition-types.ts";
import { applyEngineVerdicts, samePublishEngine } from "./port-engine-verdicts.ts";
import { preferredPortSources } from "./port-pair-selection.ts";
import { acquisitionStateFile } from "./proxy-paths.ts";
import type { PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";
import { foreignHelperNotice } from "./socket-proxy-helper.ts";
import {
  classifySocketProxy,
  hopsMatchTargets,
  isSocketProxyInstalled,
  readAnyHelperHopTargets,
} from "./socket-proxy-install.ts";
import { SOCKET_HELPER_CHANGE } from "./socket-proxy-plan.ts";
import { resolveNeedsHelper } from "./socket-proxy-setup.ts";
import { invalidateStaleRoutingMarker, observeTraefikState } from "./status.ts";
import { ensureAdvertisedPorts } from "./try-router-publication.ts";

export { AcquisitionState, readAcquisitionState, writeAcquisitionState } from "./port-acquisition-record.ts";

const OWNED_HELPER_ELSEWHERE_NOTICE: HelperNotice = {
  kind: "helper",
  reason: "wrong-hops",
  message:
    "Lando's port helper forwards ports 80 and 443 to ports this Lando cannot use, so Lando leaves it running and keeps its fallback ports.",
  remediation: "`lando setup` or `lando doctor --fix` points it here, after asking.",
};

const helperOwnsPreferred = (probed: ProbedAcquisition): boolean =>
  probed.http.bind.kind === "EADDRINUSE" &&
  probed.https.bind.kind === "EADDRINUSE" &&
  isOurSocketHelperHolder(probed.http) &&
  isOurSocketHelperHolder(probed.https);

/** The helper's public listeners are fixed at 80 and 443, so it can serve no other preferred port. */
const helperServes = (path: "http" | "https", port: number): boolean =>
  port === (path === "http" ? DESIRED_HTTP_PORT : DESIRED_HTTPS_PORT);

const helperBlocksPreferred = (
  path: "http" | "https",
  port: number,
  probe: Pick<SchemeProbe, "bind" | "holder" | "holderSystemdUnit">,
): boolean =>
  helperServes(path, port) &&
  (probe.bind.kind === "EACCES" || (probe.bind.kind === "EADDRINUSE" && isOurSocketHelperHolder(probe)));

/**
 * A helper notice is only true when the helper is what kept Lando off its preferred port:
 * the platform refused that privileged bind, or Lando's own helper holds it.
 */
const helperForcesFallback = (
  probed: ProbedAcquisition,
  lists: ReturnType<typeof resolveTryLists>,
  pair: Pick<AcquisitionDecision, "httpPort" | "httpsPort">,
): boolean => {
  const preferredHttp = lists.httpTryList[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT;
  return (
    (pair.httpPort !== preferredHttp && helperBlocksPreferred("http", preferredHttp, probed.http)) ||
    (pair.httpsPort !== preferredHttps && helperBlocksPreferred("https", preferredHttps, probed.https))
  );
};

const compatibleOwnedPair = (
  previous: AcquisitionState,
  current: ReturnType<typeof resolveTryLists>,
): boolean =>
  routerPortPairIssues({ httpPort: previous.httpPort, httpsPort: previous.httpsPort }).length === 0 &&
  previous.fingerprint.bindAddress === current.fingerprint.bindAddress &&
  previous.fingerprint.http[0] === current.fingerprint.http[0] &&
  previous.fingerprint.https[0] === current.fingerprint.https[0] &&
  current.httpTryList.includes(previous.httpPort) &&
  current.httpsTryList.includes(previous.httpsPort);

/** A preview cannot activate a helper or choose another pair to find out what setup would serve. */
export const canPreviewPorts = Effect.fnUntraced(function* (
  dependencies: TraefikProxyDependencies,
  state: AcquisitionState,
  config: ProxyConfig,
) {
  if (config.routerPin !== undefined && pinDiffers(state, config.routerPin)) return false;
  const lists = resolveTryLists({
    ...dependencies,
    ...(config.router === undefined ? {} : { router: config.router }),
    ...(config.routerPin === undefined ? {} : { routerPin: config.routerPin }),
  });
  if (!compatibleOwnedPair(state, lists)) return false;
  // Even with helpers disabled, startup retains a helper only after verifying its identity and both hops.
  if (state.mode === "socket-helper") return false;
  if (state.engine !== undefined) {
    if (dependencies.globalApp.publishEngine === undefined) return false;
    const current = yield* dependencies.globalApp
      .publishEngine({ ready: false })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!samePublishEngine(state.engine, current)) return false;
  }
  if (config.portHelper === false) return true;
  if (state.helperInstalled) return false;
  const { paths, loopbackForwarder } = dependencies;
  if (
    state.mode === "fallback" &&
    paths.platform === "darwin" &&
    paths.userDataRoot !== undefined &&
    loopbackForwarder !== undefined &&
    usesDefaultForwarderPorts(lists)
  ) {
    // Startup can reload installed LaunchAgents before it reuses the fallback ports.
    return !(yield* hasOwnedForwarderPlist(loopbackForwarder, paths.userDataRoot).pipe(
      Effect.orElseSucceed(() => true),
    ));
  }
  return true;
});

export type PortAcquisition = AcquisitionDecision & {
  readonly routerServing: boolean;
  readonly publishPorts: readonly number[];
  readonly speculative: readonly number[];
};

export const persistPortAcquisition = Effect.fn("TraefikRouter.persistPortAcquisition")(function* (
  dependencies: TraefikProxyDependencies,
  options: {
    readonly rescan?: boolean;
    readonly engine?: PublishEngine;
    readonly verdicts?: ReadonlyMap<number, EngineVerdict>;
    readonly useHelper?: boolean;
  } = {},
): Effect.fn.Return<PortAcquisition, unknown> {
  const lists = resolveTryLists(dependencies);
  const previous = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  const verdicts = options.verdicts ?? new Map<number, EngineVerdict>();
  const sameEngine = samePublishEngine(previous?.engine, options.engine);
  const engineChanged = previous?.engine !== undefined && options.engine !== undefined && !sameEngine;
  const engine = options.engine === undefined ? {} : { engine: options.engine };
  const applied =
    previous?.appliedFingerprint === undefined ? {} : { appliedFingerprint: previous.appliedFingerprint };
  const pin = dependencies.routerPin;
  const previousPair =
    previous === undefined
      ? undefined
      : {
          ...previous,
          helperInstalled: previous.helperInstalled === true,
          socketsActive: previous.mode === "socket-helper",
        };
  if (
    verdicts.size === 0 &&
    pin !== undefined &&
    previousPair !== undefined &&
    pinDiffers(previousPair, pin)
  ) {
    const observation = yield* observeTraefikState(dependencies);
    if (observation !== "stopped") return yield* Effect.fail(pinMismatch(previousPair, pin, observation));
  }
  const persist = (state: AcquisitionState) =>
    invalidateStaleRoutingMarker(dependencies, state).pipe(
      Effect.andThen(
        writeAcquisitionState(dependencies.fileSystem, dependencies.paths, { ...state, ...engine }),
      ),
    );
  let helperInstalled =
    dependencies.socketProxy === undefined ? false : yield* isSocketProxyInstalled(dependencies.socketProxy);
  const preferredHttp = lists.httpTryList[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT;
  const linuxLike = dependencies.paths.platform === "linux" || dependencies.paths.platform === "wsl";
  const canUseHelper = options.useHelper !== false && linuxLike && lists.bindAddress === "127.0.0.1";
  const reusableOwnedPair = (state: AcquisitionState | undefined): state is AcquisitionState =>
    state !== undefined &&
    options.rescan !== true &&
    !engineChanged &&
    (state.mode !== "socket-helper" || (canUseHelper && helperInstalled)) &&
    compatibleOwnedPair(state, lists);
  // A running publication identifies its listener. The helper's public sockets need their own
  // verification because the router publishes only the backend hops.
  const reusePair = reusableOwnedPair(previous) ? previous : undefined;
  const observe = (ports: readonly number[]) =>
    observeRouterPorts(dependencies, ports, lists.bindAddress) ?? Effect.succeed(undefined);
  let published =
    reusePair !== undefined &&
    reusePair.mode !== "socket-helper" &&
    (reusePair.httpPort === preferredHttp || reusePair.httpsPort === preferredHttps)
      ? yield* observe([reusePair.httpPort, reusePair.httpsPort])
      : undefined;
  const applyVerdicts = (observed: ProbedAcquisition) => ({
    observed,
    ...applyEngineVerdicts(observed, verdicts, options.engine?.rootless === false),
  });
  // A partial check already covers the public listeners, the preferred ports and the helper hops.
  // Extend it with the remaining candidates only if needed. A publication retry starts a new check.
  const only =
    reusePair === undefined
      ? undefined
      : new Set([
          preferredHttp,
          preferredHttps,
          DESIRED_HTTP_PORT,
          DESIRED_HTTPS_PORT,
          reusePair.httpPort,
          reusePair.httpsPort,
          ...(reusePair.bindHttpPort === undefined ? [] : [reusePair.bindHttpPort]),
          ...(reusePair.bindHttpsPort === undefined ? [] : [reusePair.bindHttpsPort]),
        ]);
  const current = applyVerdicts(
    yield* probeCurrent(dependencies, lists, {
      holders: "occupied",
      running: published?.running ?? [],
      ...(only === undefined ? {} : { only }),
    }),
  );
  const extend = Effect.fnUntraced(function* (ports: readonly number[]) {
    if (only === undefined) return current;
    const remaining = new Set(ports.filter((port) => !only.has(port)));
    if (remaining.size === 0) return current;
    const extra = yield* probeCandidates(dependencies, lists, remaining);
    const observed = current.observed;
    const guestOccupied = [...(observed.guestOccupied ?? []), ...(extra.guestOccupied ?? [])];
    return applyVerdicts({
      ...observed,
      httpBinds: { ...observed.httpBinds, ...extra.httpBinds },
      httpsBinds: { ...observed.httpsBinds, ...extra.httpsBinds },
      ...(guestOccupied.length === 0 ? {} : { guestOccupied }),
    });
  });
  const backends = [...DEFAULT_BACKEND_HTTP_TRY_LIST, ...DEFAULT_BACKEND_HTTPS_TRY_LIST];
  const allCandidates = yield* Effect.cached(
    extend([...lists.httpTryList, ...lists.httpsTryList, ...backends]),
  );
  const trial =
    ({ speculative }: { readonly speculative: ReadonlySet<number> }) =>
    (
      decision: AcquisitionDecision,
      publishPorts: readonly number[],
      routerServing: boolean,
    ): PortAcquisition => ({
      ...decision,
      routerServing,
      publishPorts,
      speculative: publishPorts.filter((port) => speculative.has(port)),
    });
  if (canUseHelper && helperInstalled && helperOwnsPreferred(current.observed)) {
    // Re-verifying the persisted helper hops needs no other candidate; adopting a helper does.
    const full =
      reusePair !== undefined && reusePair.mode === "socket-helper" ? current : yield* allCandidates;
    const targets = yield* usableHelperHopTargets(dependencies, full.probed, lists.bindAddress, verdicts);
    if (targets !== undefined) {
      const decision = {
        mode: "socket-helper" as const,
        httpPort: DESIRED_HTTP_PORT,
        httpsPort: DESIRED_HTTPS_PORT,
        notices: [],
        fingerprint: lists.fingerprint,
      };
      yield* persist({
        ...decision,
        ...applied,
        helperInstalled: true,
        socketsActive: true,
        bindHttpPort: targets.httpTarget,
        bindHttpsPort: targets.httpsTarget,
      });
      if (targets.serving && !engineChanged) {
        const { fileSystem, paths } = dependencies;
        yield* ensureAdvertisedPorts(dependencies, previous, decision).pipe(
          Effect.onExit((exit) =>
            exit._tag === "Success"
              ? Effect.void
              : previous === undefined
                ? fileSystem.remove(acquisitionStateFile(paths))
                : writeAcquisitionState(fileSystem, paths, previous),
          ),
        );
      }
      return trial(full)(
        decision,
        [targets.httpTarget, targets.httpsTarget],
        targets.serving && !engineChanged,
      );
    }
  }
  const helperOwnership =
    dependencies.socketProxy === undefined
      ? { kind: "absent" as const }
      : yield* classifySocketProxy(dependencies.socketProxy);
  const helperForeign = helperOwnership.kind === "foreign" || helperOwnership.kind === "unmarked";
  const configureForeign = helperForeign && dependencies.socketProxy?.intent === "configure";
  const helperMarked =
    helperOwnership.kind === "owned" ||
    (helperOwnership.kind === "foreign" && helperOwnership.reason !== "mixed");
  let helperFallbackNotices: readonly AcquisitionNotice[] =
    canUseHelper && helperForeign
      ? [
          foreignHelperNotice(
            helperOwnership,
            dependencies.socketProxy?.intent === "configure" ? "commands" : "brief",
          ),
        ]
      : [];
  const ownedHelperOnOtherHops =
    helperOwnership.kind === "owned" && helperInstalled && helperOwnsPreferred(current.probed);
  // Only the approved helper change retargets it, in place, so only setup or `lando doctor --fix`
  // with that approval touches it. Anything else, `lando start` above all, leaves it serving and
  // keeps the fallback ports.
  const helperApproved =
    dependencies.socketProxy?.intent === "configure" &&
    dependencies.socketProxy.hostChanges?.approved(SOCKET_HELPER_CHANGE) !== undefined;
  const repairOwnedHelper = ownedHelperOnOtherHops && helperApproved;
  if (canUseHelper && ownedHelperOnOtherHops) {
    helperFallbackNotices = [...helperFallbackNotices, OWNED_HELPER_ELSEWHERE_NOTICE];
  }
  if (
    canUseHelper &&
    (!helperForeign || configureForeign) &&
    (preferredEacces(current.probed) || repairOwnedHelper || configureForeign) &&
    dependencies.socketProxy !== undefined
  ) {
    const full =
      reusePair !== undefined && dependencies.socketProxy.intent !== "configure"
        ? yield* extend(backends)
        : yield* allCandidates;
    const { probed } = full;
    const backendOccupied = [...Object.entries(probed.httpBinds), ...Object.entries(probed.httpsBinds)]
      .filter(([, bind]) => bind.kind === "EADDRINUSE")
      .map(([port]) => Number(port));
    const priorTargets = configureForeign
      ? yield* readAnyHelperHopTargets(dependencies.socketProxy)
      : undefined;
    const ownedBackends = yield* ownedRouterPorts(
      dependencies,
      [
        ...backendOccupied,
        ...(priorTargets === undefined ? [] : [priorTargets.httpTarget, priorTargets.httpsTarget]),
      ].filter((port) => !verdicts.has(port)),
    );
    const hops = yield* Effect.try({
      try: () =>
        chooseHelperBindPorts({
          httpBinds: probed.httpBinds,
          httpsBinds: probed.httpsBinds,
          ownedPorts: ownedBackends,
        }),
      catch: (error) => error,
    }).pipe(Effect.result);
    if (hops._tag === "Success") {
      const resolved = yield* resolveNeedsHelper(dependencies.socketProxy, {
        httpTarget: hops.success.bindHttpPort,
        httpsTarget: hops.success.bindHttpsPort,
      });
      // An attempted helper change can invalidate the earlier publication evidence.
      published = undefined;
      helperInstalled = resolved.helperInstalled;
      if (resolved.decision.mode === "socket-helper" && resolved.socketsActive) {
        const decision = { ...resolved.decision, fingerprint: lists.fingerprint };
        yield* persist({
          ...decision,
          mode: "socket-helper",
          ...applied,
          helperInstalled: true,
          socketsActive: true,
          bindHttpPort: hops.success.bindHttpPort,
          bindHttpsPort: hops.success.bindHttpsPort,
        });
        return trial(full)(decision, [hops.success.bindHttpPort, hops.success.bindHttpsPort], false);
      }
      helperFallbackNotices = resolved.decision.notices;
    }
  }
  const selectionProbes = (observed: ProbedAcquisition, retained?: AcquisitionState) => {
    const http = { ...observed.http, bind: observed.httpBinds[preferredHttp] ?? observed.http.bind };
    const https = { ...observed.https, bind: observed.httpsBinds[preferredHttps] ?? observed.https.bind };
    const hasHelperNotice = helperFallbackNotices.length > 0;
    const httpRefusal =
      verdicts.get(preferredHttp) ??
      (retained?.refusedBy?.http === "engine" ? retained.fallbackReasons?.http : undefined);
    const httpsRefusal =
      verdicts.get(preferredHttps) ??
      (retained?.refusedBy?.https === "engine" ? retained.fallbackReasons?.https : undefined);
    return {
      platform: dependencies.paths.platform,
      http: {
        ...http,
        ...(httpRefusal === undefined || httpRefusal === "retained" ? {} : { engineRefusal: httpRefusal }),
        socketProxyMarked: helperMarked,
        skipPermissionDetail: hasHelperNotice && helperBlocksPreferred("http", preferredHttp, http),
      },
      https: {
        ...https,
        ...(httpsRefusal === undefined || httpsRefusal === "retained" ? {} : { engineRefusal: httpsRefusal }),
        socketProxyMarked: helperMarked,
        skipPermissionDetail: hasHelperNotice && helperBlocksPreferred("https", preferredHttps, https),
      },
    };
  };
  if (reusableOwnedPair(previous) && previousPair !== undefined) {
    const { observed, probed } = current;
    const publishPorts = [
      previous.bindHttpPort ?? previous.httpPort,
      previous.bindHttpsPort ?? previous.httpsPort,
    ];
    const evidence = published ?? (yield* observe(publishPorts));
    const owned =
      evidence === undefined
        ? yield* stillOwnPersisted(dependencies, previousPair, probed, lists.bindAddress)
        : publishPorts.every((port) => evidence.owned.includes(port));
    if (
      owned &&
      (previous.mode !== "socket-helper" ||
        (dependencies.socketProxy !== undefined &&
          [observed.http, observed.https].every(
            (scheme) => scheme.bind.kind !== "EADDRINUSE" || isOurSocketHelperHolder(scheme),
          ) &&
          (yield* hopsMatchTargets(dependencies.socketProxy, previous.bindHttpPort, previous.bindHttpsPort))))
    ) {
      const pair = { httpPort: previous.httpPort, httpsPort: previous.httpsPort };
      const selection: AcquisitionDecision =
        previous.mode === "fallback"
          ? describePortSelection(
              pair,
              lists.fingerprint,
              selectionProbes(probed, sameEngine ? previous : undefined),
            )
          : { ...pair, mode: previous.mode, fingerprint: lists.fingerprint, notices: [] };
      const notices = [
        ...(helperForcesFallback(probed, lists, previous) ? helperFallbackNotices : []),
        ...selection.notices,
      ];
      if (
        !fingerprintsEqual(previous.fingerprint, lists.fingerprint) ||
        previous.helperInstalled !== helperInstalled ||
        (previous.engine === undefined && options.engine !== undefined) ||
        selection.fallbackReasons?.http !== previous.fallbackReasons?.http ||
        selection.fallbackReasons?.https !== previous.fallbackReasons?.https ||
        selection.refusedBy?.http !== previous.refusedBy?.http ||
        selection.refusedBy?.https !== previous.refusedBy?.https
      ) {
        const refreshed = { fingerprint: lists.fingerprint };
        yield* persist(
          previous.mode === "socket-helper"
            ? { ...previous, ...refreshed }
            : selection.mode === "fallback"
              ? {
                  ...applied,
                  ...selection,
                  helperInstalled,
                  ...(previous.socketsActive === false ? { socketsActive: false } : {}),
                }
              : { ...previous, ...refreshed, helperInstalled },
        );
      } else yield* invalidateStaleRoutingMarker(dependencies, previous);
      return trial(current)(
        { ...selection, notices },
        publishPorts,
        evidence !== undefined && publishPorts.every((port) => evidence.running.includes(port)),
      );
    }
  }
  const full = yield* allCandidates;
  const available = yield* reclaimRouterPorts(
    dependencies,
    full.probed,
    { http: preferredHttp, https: preferredHttps },
    verdicts,
  );
  const probes = selectionProbes(available);
  const classifiedOrDirect = yield* classifyOrFail({
    helperInstalled,
    socketsActive: false,
    ...probes,
    httpBinds: available.httpBinds,
    httpsBinds: available.httpsBinds,
    httpTryList: lists.httpTryList,
    httpsTryList: lists.httpsTryList,
    bindAddress: lists.bindAddress,
    preferredSources: preferredPortSources(dependencies, { http: preferredHttp, https: preferredHttps }),
  }).pipe(
    Effect.catch((error) =>
      error instanceof RouterPortsExhausted
        ? Effect.fail(
            withPortFailureReasons(error, {
              httpBinds: full.observed.httpBinds,
              httpsBinds: full.observed.httpsBinds,
              verdicts,
              ...(full.observed.guestOccupied === undefined
                ? {}
                : { guestOccupied: full.observed.guestOccupied }),
            }),
          )
        : Effect.fail(error),
    ),
  );
  const classified = yield* enrichOccupiedFallbackSelection(dependencies, {
    ...(options.engine === undefined ? {} : { engine: options.engine }),
    bindAddress: lists.bindAddress,
    fingerprint: lists.fingerprint,
    preferred: { http: preferredHttp, https: preferredHttps },
    probes,
    decision: classifiedOrDirect,
  });
  const notices = [
    ...(helperForcesFallback(available, lists, classified) ? helperFallbackNotices : []),
    ...classified.notices,
  ];
  const decision = {
    ...classified,
    notices,
  };
  const { refusedBy: _refusedBy, ...selection } = decision;
  yield* persist({
    ...(options.engine === undefined ? selection : decision),
    ...applied,
    helperInstalled,
    socketsActive: false,
  });
  return trial(full)(decision, [decision.httpPort, decision.httpsPort], false);
});
