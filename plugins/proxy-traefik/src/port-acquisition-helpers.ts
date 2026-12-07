import { RouterPortPinMismatch } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";

import { type OccupiedPortHolderFields, fieldsFromPortHolder } from "./occupied-port-warning.ts";
import {
  type AcquisitionFingerprint,
  type BindOutcome,
  type ClassifyAcquisitionInput,
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  DEFAULT_HTTPS_TRY_LIST,
  DEFAULT_HTTP_TRY_LIST,
  DESIRED_HTTPS_PORT,
  DESIRED_HTTP_PORT,
  LOOPBACK_HOST,
  classifyAcquisition,
  probeBind,
  uniquePorts,
} from "./port-acquisition.ts";
import { ownedRouterPorts } from "./port-acquisition-ownership.ts";
import { identifyAnyPortHolder, systemdUnitForPid } from "./preferred-host-ports-linux.ts";
import { type ProcWalk, systemProcWalk } from "./proc-walk.ts";
import type { TraefikProxyDependencies, TraefikStateObservation } from "./proxy-types.ts";
import { normalizeRouterBindAddress } from "./router-bind-address.ts";

export type ResolvedTryLists = {
  readonly httpTryList: readonly number[];
  readonly httpsTryList: readonly number[];
  readonly bindAddress: string;
  readonly fingerprint: AcquisitionFingerprint;
};

export type ProbedAcquisition = {
  readonly http: ClassifyAcquisitionInput["http"];
  readonly https: ClassifyAcquisitionInput["https"];
  readonly httpBinds: Readonly<Record<number, BindOutcome>>;
  readonly httpsBinds: Readonly<Record<number, BindOutcome>>;
};

export type PersistedPair = {
  readonly httpPort: number;
  readonly httpsPort: number;
  readonly helperInstalled: boolean;
  readonly socketsActive: boolean;
  readonly bindHttpPort?: number;
  readonly bindHttpsPort?: number;
};

/**
 * Which failed preferred binds get their holder named by a `/proc` walk, which can cost tens of
 * milliseconds. Only occupancy diagnostics read the holder of an `EADDRINUSE` port; helper planning
 * also names the holder of an `EACCES` port, because an unprivileged bind to a port Lando's helper
 * already listens on fails with `EACCES`.
 */
export type HolderLookup = "occupied" | "any-failure";

const holderFieldsFor = (
  walk: ProcWalk,
  port: number,
  named: boolean,
): Effect.Effect<OccupiedPortHolderFields | undefined> =>
  !named
    ? Effect.succeed(undefined)
    : Effect.promise(async () => {
        const found = await identifyAnyPortHolder(port, walk);
        if (found === undefined) return undefined;
        return fieldsFromPortHolder(found, await systemdUnitForPid(found.pid, walk));
      });

export const fingerprintsEqual = (left: AcquisitionFingerprint, right: AcquisitionFingerprint): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const overlayTryList = (
  preferred: number | undefined,
  fallbacks: readonly number[] | undefined,
  defaults: readonly number[],
): readonly number[] => {
  const nextPreferred = preferred ?? defaults[0];
  if (nextPreferred === undefined) return defaults;
  return [nextPreferred, ...(fallbacks ?? defaults.slice(1))];
};

const WINDOWS_EXTRA_HTTP_PORTS = [48081, 58081, 48082, 58082] as const;
const WINDOWS_EXTRA_HTTPS_PORTS = [48444, 58444, 48445, 58445] as const;

const samePorts = (left: readonly number[], right: readonly number[]): boolean =>
  left.length === right.length && left.every((port, index) => port === right[index]);

const windowsTryList = (
  fingerprint: readonly number[] | undefined,
  preferred: number | undefined,
  fallbacks: readonly number[] | undefined,
  pin: number | undefined,
  defaults: readonly number[],
  extra: readonly number[],
): readonly number[] => {
  const routerList = overlayTryList(preferred, fallbacks, defaults);
  const explicitlyConfigured = preferred !== undefined || fallbacks !== undefined;
  const supplied = explicitlyConfigured ? routerList : (fingerprint ?? routerList);
  return !explicitlyConfigured && pin === undefined && samePorts(supplied, defaults)
    ? [...defaults, ...extra]
    : supplied;
};

export const resolveTryLists = (dependencies: TraefikProxyDependencies): ResolvedTryLists => {
  const bindAddress = normalizeRouterBindAddress(
    dependencies.router?.bindAddress ?? dependencies.fingerprint?.bindAddress ?? LOOPBACK_HOST,
  );
  if (dependencies.paths.platform !== "win32") {
    const httpTryList =
      dependencies.fingerprint?.http ??
      overlayTryList(
        dependencies.router?.httpPort,
        dependencies.router?.httpFallbacks,
        DEFAULT_HTTP_TRY_LIST,
      );
    const httpsTryList =
      dependencies.fingerprint?.https ??
      overlayTryList(
        dependencies.router?.httpsPort,
        dependencies.router?.httpsFallbacks,
        DEFAULT_HTTPS_TRY_LIST,
      );
    const fingerprint = {
      http: [...httpTryList],
      https: [...httpsTryList],
      bindAddress,
    };
    return { httpTryList, httpsTryList, bindAddress, fingerprint };
  }
  const httpTryList = windowsTryList(
    dependencies.fingerprint?.http,
    dependencies.router?.httpPort,
    dependencies.router?.httpFallbacks,
    dependencies.routerPin?.httpPort,
    DEFAULT_HTTP_TRY_LIST,
    WINDOWS_EXTRA_HTTP_PORTS,
  );
  const httpsTryList = windowsTryList(
    dependencies.fingerprint?.https,
    dependencies.router?.httpsPort,
    dependencies.router?.httpsFallbacks,
    dependencies.routerPin?.httpsPort,
    DEFAULT_HTTPS_TRY_LIST,
    WINDOWS_EXTRA_HTTPS_PORTS,
  );
  return {
    httpTryList,
    httpsTryList,
    bindAddress,
    fingerprint: { http: [...httpTryList], https: [...httpsTryList], bindAddress },
  };
};

export const classifyOrFail = (input: ClassifyAcquisitionInput) =>
  Effect.try({
    try: () => classifyAcquisition(input),
    catch: (error) => error,
  });

const probeTryList = Effect.fnUntraced(function* (
  host: string,
  tryList: readonly number[],
  probe: (host: string, port: number) => Effect.Effect<BindOutcome>,
) {
  const binds: Record<number, BindOutcome> = {};
  for (const port of tryList) {
    binds[port] = yield* probe(host, port);
  }
  return binds;
});

const completeOverrideBinds = (input: {
  readonly tryList: readonly number[];
  readonly preferred: number;
  readonly scheme: ClassifyAcquisitionInput["http"];
  readonly binds: Readonly<Record<number, BindOutcome>> | undefined;
}): Readonly<Record<number, BindOutcome>> => {
  if (input.binds !== undefined) {
    const completed: Record<number, BindOutcome> = { ...input.binds };
    for (const port of input.tryList) {
      if (completed[port] === undefined) completed[port] = { kind: "success" };
    }
    return completed;
  }
  const preferredBind: BindOutcome =
    input.scheme.forward.kind === "success" ? { kind: "success" } : input.scheme.bind;
  const completed: Record<number, BindOutcome> = {};
  for (const port of input.tryList) {
    completed[port] = port === input.preferred ? preferredBind : { kind: "success" };
  }
  return completed;
};

type CandidateBinds = Pick<ProbedAcquisition, "httpBinds" | "httpsBinds">;

/**
 * Bind-probes the candidates, or only those in `only`. A partial probe's bind maps hold just the
 * ports it probed, so it can answer questions about those ports but never choose a candidate.
 */
export const probeCandidates = Effect.fn("TraefikRouter.probeCandidates")(function* (
  dependencies: TraefikProxyDependencies,
  lists: ResolvedTryLists,
  only?: ReadonlySet<number>,
): Effect.fn.Return<CandidateBinds, unknown> {
  const within = (ports: readonly number[]) =>
    only === undefined ? ports : ports.filter((port) => only.has(port));
  const httpPorts = within(uniquePorts(lists.httpTryList, DEFAULT_BACKEND_HTTP_TRY_LIST));
  const httpsPorts = within(uniquePorts(lists.httpsTryList, DEFAULT_BACKEND_HTTPS_TRY_LIST));
  const override = dependencies.socketProxy?.classifyOverride;
  if (override !== undefined) {
    return {
      httpBinds: completeOverrideBinds({
        tryList: httpPorts,
        preferred: lists.httpTryList[0] ?? DESIRED_HTTP_PORT,
        scheme: override.http,
        binds: override.httpBinds,
      }),
      httpsBinds: completeOverrideBinds({
        tryList: httpsPorts,
        preferred: lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT,
        scheme: override.https,
        binds: override.httpsBinds,
      }),
    };
  }
  const probe = dependencies.probeBind ?? probeBind;
  const httpBinds = { ...(yield* probeTryList(lists.bindAddress, httpPorts, probe)) };
  const httpsBinds = { ...(yield* probeTryList(lists.bindAddress, httpsPorts, probe)) };
  const guestOccupied = new Set(
    dependencies.paths.platform === "win32"
      ? yield* dependencies.globalApp.occupiedPublishPorts?.(uniquePorts(httpPorts, httpsPorts)) ??
          Effect.succeed([])
      : [],
  );
  const guestOwned = yield* ownedRouterPorts(dependencies, [...guestOccupied]);
  for (const port of guestOccupied) {
    if (guestOwned.has(port)) continue;
    if (httpBinds[port]?.kind === "success") httpBinds[port] = { kind: "EADDRINUSE", code: "EADDRINUSE" };
    if (httpsBinds[port]?.kind === "success") httpsBinds[port] = { kind: "EADDRINUSE", code: "EADDRINUSE" };
  }
  return { httpBinds, httpsBinds };
});

/** Probes the candidates (see `probeCandidates`, which `only` restricts) and the preferred ports' holders. */
export const probeCurrent = Effect.fn("TraefikRouter.probeCurrent")(function* (
  dependencies: TraefikProxyDependencies,
  lists: ResolvedTryLists,
  options: { readonly holders: HolderLookup; readonly only?: ReadonlySet<number> },
): Effect.fn.Return<ProbedAcquisition, unknown> {
  const { httpBinds, httpsBinds } = yield* probeCandidates(dependencies, lists, options.only);
  const override = dependencies.socketProxy?.classifyOverride;
  if (override !== undefined) return { http: override.http, https: override.https, httpBinds, httpsBinds };
  const preferredHttp = lists.httpTryList[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = lists.httpsTryList[0] ?? DESIRED_HTTPS_PORT;
  const httpBind = httpBinds[preferredHttp] ?? { kind: "other-error" as const };
  const httpsBind = httpsBinds[preferredHttps] ?? { kind: "other-error" as const };
  const walk = dependencies.procWalk ?? systemProcWalk;
  const named = (bind: BindOutcome): boolean =>
    options.holders === "occupied" ? bind.kind === "EADDRINUSE" : bind.kind !== "success";
  const httpHolder = yield* holderFieldsFor(walk, preferredHttp, named(httpBind));
  const httpsHolder = yield* holderFieldsFor(walk, preferredHttps, named(httpsBind));
  return {
    http: {
      bind: httpBind,
      forward: { kind: "failure" as const },
      ...(httpHolder === undefined ? {} : httpHolder),
    },
    https: {
      bind: httpsBind,
      forward: { kind: "failure" as const },
      ...(httpsHolder === undefined ? {} : httpsHolder),
    },
    httpBinds,
    httpsBinds,
  };
});

const publicPortStillOwned = (
  bind: BindOutcome | undefined,
  owned: ReadonlySet<number>,
  port: number,
): boolean => {
  return bind?.kind === "EADDRINUSE" && owned.has(port);
};

export const stillOwnPersisted = Effect.fn("TraefikRouter.stillOwnPersisted")(function* (
  dependencies: TraefikProxyDependencies,
  previous: PersistedPair,
  probed: ProbedAcquisition,
  bindAddress: string,
) {
  if (previous.socketsActive) {
    const { bindHttpPort, bindHttpsPort } = previous;
    if (bindHttpPort === undefined || bindHttpsPort === undefined) return false;
    // The provider owns the backend hops, not the systemd listeners on the public ports.
    const owned = yield* ownedRouterPorts(dependencies, [bindHttpPort, bindHttpsPort]);
    return owned.has(bindHttpPort) && owned.has(bindHttpsPort);
  }
  if (dependencies.paths.platform === "win32" && dependencies.globalApp.ownedPublishPorts !== undefined) {
    const owned = new Set(
      yield* dependencies.globalApp.ownedPublishPorts(ServiceName.make("traefik"), [
        previous.httpPort,
        previous.httpsPort,
      ]),
    );
    return owned.has(previous.httpPort) && owned.has(previous.httpsPort);
  }
  // Reuse the candidate probe; a port it skipped is probed now.
  const probe = dependencies.probeBind ?? probeBind;
  const bindOf = (binds: Readonly<Record<number, BindOutcome>>, port: number) => {
    const known = binds[port];
    return known === undefined ? probe(bindAddress, port) : Effect.succeed(known);
  };
  const httpBind = yield* bindOf(probed.httpBinds, previous.httpPort);
  const httpsBind = yield* bindOf(probed.httpsBinds, previous.httpsPort);
  const occupied = [
    ...(httpBind.kind === "EADDRINUSE" ? [previous.httpPort] : []),
    ...(httpsBind.kind === "EADDRINUSE" ? [previous.httpsPort] : []),
  ];
  const owned = yield* ownedRouterPorts(dependencies, occupied);
  return (
    publicPortStillOwned(httpBind, owned, previous.httpPort) &&
    publicPortStillOwned(httpsBind, owned, previous.httpsPort)
  );
});

export const pinMismatch = (
  previous: PersistedPair,
  pin: NonNullable<TraefikProxyDependencies["routerPin"]>,
  observation: Exclude<TraefikStateObservation, "stopped">,
): RouterPortPinMismatch => {
  const provider = typeof observation === "object" ? observation.providerId : undefined;
  return new RouterPortPinMismatch({
    message:
      observation === "running"
        ? "Landofile router pin does not match the persisted host-router pair."
        : `Lando could not confirm that Traefik is stopped${provider === undefined ? "" : ` on provider ${provider}`}, so it cannot change the saved router ports.`,
    proxyId: "traefik",
    runningHttp: previous.httpPort,
    runningHttps: previous.httpsPort,
    ...(pin.httpPort === undefined ? {} : { requestedHttp: pin.httpPort }),
    ...(pin.httpsPort === undefined ? {} : { requestedHttps: pin.httpsPort }),
    remediation:
      observation === "running"
        ? "Align router.httpPort/httpsPort with the running pair, or set those ports in config.yml and run lando setup."
        : `Make sure ${provider === undefined ? "the provider that runs Traefik" : `provider ${provider}`} is installed and reachable. To stay on that provider, run \`lando global:stop --service=traefik\` and retry. To switch, stop apps that depend on the old provider's global services, then run \`lando setup --provider=<new-provider>\` to retire its global app.`,
  });
};

export const pinDiffers = (
  previous: PersistedPair,
  pin: NonNullable<TraefikProxyDependencies["routerPin"]>,
): boolean =>
  (pin.httpPort !== undefined && pin.httpPort !== previous.httpPort) ||
  (pin.httpsPort !== undefined && pin.httpsPort !== previous.httpsPort);

export const preferredEacces = (probed: ProbedAcquisition): boolean => {
  const httpBind = probed.httpBinds[DESIRED_HTTP_PORT] ?? probed.http.bind;
  const httpsBind = probed.httpsBinds[DESIRED_HTTPS_PORT] ?? probed.https.bind;
  return httpBind.kind === "EACCES" || httpsBind.kind === "EACCES";
};
