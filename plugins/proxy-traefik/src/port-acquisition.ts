import { RouterPortsExhausted } from "@lando/sdk/errors";
import {
  DEFAULT_ROUTER_HTTPS_PORTS,
  DEFAULT_ROUTER_HTTP_PORTS,
  type RouterFallbackReason,
} from "@lando/sdk/schema";
import { fallbackPortNotices } from "./occupied-port-warning.ts";
import type {
  AcquisitionFingerprint,
  BindOutcome,
  DirectOrFallback,
  PortPair,
  SelectionProbes,
} from "./port-acquisition-types.ts";
import type { ProxyPaths } from "./proxy-types.ts";

export type {
  AcquisitionDecision,
  AcquisitionFingerprint,
  BindOutcome,
  EngineVerdict,
  ForwardOutcome,
  SchemeProbe,
} from "./port-acquisition-types.ts";

export const DESIRED_HTTP_PORT = 80;
export const DESIRED_HTTPS_PORT = 443;
export const LOOPBACK_HOST = "127.0.0.1" as const;

export const DEFAULT_HTTP_TRY_LIST = DEFAULT_ROUTER_HTTP_PORTS;
export const DEFAULT_HTTPS_TRY_LIST = DEFAULT_ROUTER_HTTPS_PORTS;
export const DEFAULT_BACKEND_HTTP_TRY_LIST = [38080, 48080, 58080] as const;
export const DEFAULT_BACKEND_HTTPS_TRY_LIST = [38443, 48443, 58443] as const;

export type ClassifyAcquisitionInput = {
  readonly platform: ProxyPaths["platform"];
  readonly helperInstalled: boolean;
  readonly socketsActive: boolean;
  readonly httpBinds?: Readonly<Record<number, BindOutcome>>;
  readonly httpsBinds?: Readonly<Record<number, BindOutcome>>;
  readonly httpTryList?: readonly number[];
  readonly httpsTryList?: readonly number[];
  readonly bindAddress?: string;
} & SelectionProbes;

const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
};

export const isOurSocketHelperHolder = (probe: {
  readonly holder?: string;
  readonly holderSystemdUnit?: string;
}): boolean => {
  // Identify Lando's helper only via lando-proxy-* units, never truncated systemd-socket-proxyd comm.
  return probe.holderSystemdUnit?.startsWith("lando-proxy-") === true;
};

export const uniquePorts = (left: readonly number[], right: readonly number[]): readonly number[] => {
  const seen = new Set<number>();
  const next: number[] = [];
  for (const port of [...left, ...right]) {
    if (seen.has(port)) continue;
    seen.add(port);
    next.push(port);
  }
  return next;
};

export const defaultAcquisitionFingerprint = (
  bindAddress: string = LOOPBACK_HOST,
): AcquisitionFingerprint => ({
  http: [...DEFAULT_HTTP_TRY_LIST],
  https: [...DEFAULT_HTTPS_TRY_LIST],
  bindAddress,
});

const firstAvailablePort = (
  tryList: readonly number[],
  binds: Readonly<Record<number, BindOutcome>> | undefined,
  preferredBind: BindOutcome,
): number | undefined =>
  tryList.find(
    (port, index) => (binds?.[port] ?? (index === 0 ? preferredBind : undefined))?.kind === "success",
  );

const preferredFallbackReason = (bind: BindOutcome): RouterFallbackReason => {
  switch (bind.kind) {
    case "success":
      return "retained";
    case "EADDRINUSE":
      return "occupied";
    case "EACCES":
      return "permission-denied";
    case "other-error":
      return "unknown";
    default:
      return assertNever(bind);
  }
};

export const describePortSelection = (
  pair: PortPair,
  fingerprint: AcquisitionFingerprint,
  probes: SelectionProbes,
): DirectOrFallback => {
  const preferredHttp = fingerprint.http[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = fingerprint.https[0] ?? DESIRED_HTTPS_PORT;
  const httpReason =
    pair.httpPort === preferredHttp
      ? undefined
      : (probes.http.engineRefusal ?? preferredFallbackReason(probes.http.bind));
  const httpsReason =
    pair.httpsPort === preferredHttps
      ? undefined
      : (probes.https.engineRefusal ?? preferredFallbackReason(probes.https.bind));
  const fallbackReasons =
    httpReason !== undefined
      ? { http: httpReason, ...(httpsReason === undefined ? {} : { https: httpsReason }) }
      : httpsReason === undefined
        ? undefined
        : { https: httpsReason };
  if (fallbackReasons === undefined) return { ...pair, fingerprint, mode: "direct", notices: [] };
  const httpRefusedByEngine = httpReason !== undefined && probes.http.engineRefusal !== undefined;
  const httpsRefusedByEngine = httpsReason !== undefined && probes.https.engineRefusal !== undefined;
  const noticeHolder = (probe: SelectionProbes["http"], refusedByEngine: boolean) =>
    refusedByEngine ? (probe.peer === undefined ? {} : { peer: probe.peer }) : probe;
  return {
    ...pair,
    fingerprint,
    mode: "fallback",
    fallbackReasons,
    ...(httpRefusedByEngine || httpsRefusedByEngine
      ? {
          refusedBy: {
            ...(httpRefusedByEngine ? { http: "engine" as const } : {}),
            ...(httpsRefusedByEngine ? { https: "engine" as const } : {}),
          },
        }
      : {}),
    notices: fallbackPortNotices({
      bindAddress: fingerprint.bindAddress,
      ...(probes.platform === undefined ? {} : { platform: probes.platform }),
      http: {
        preferred: preferredHttp,
        chosen: pair.httpPort,
        holder: noticeHolder(probes.http, httpRefusedByEngine),
        engineRefusal: httpRefusedByEngine,
        reason: httpReason,
        skipPermissionDetail: probes.http.skipPermissionDetail === true,
      },
      https: {
        preferred: preferredHttps,
        chosen: pair.httpsPort,
        holder: noticeHolder(probes.https, httpsRefusedByEngine),
        engineRefusal: httpsRefusedByEngine,
        reason: httpsReason,
        skipPermissionDetail: probes.https.skipPermissionDetail === true,
      },
    }),
  };
};

const portsExhausted = (input: {
  readonly bindAddress: string;
  readonly httpTried: readonly number[];
  readonly httpsTried: readonly number[];
  readonly exhausted: "http" | "https" | "both";
}): RouterPortsExhausted =>
  new RouterPortsExhausted({
    message: "No free host port remained on the router try list.",
    proxyId: "traefik",
    bindAddress: input.bindAddress,
    httpTried: [...input.httpTried],
    httpsTried: [...input.httpsTried],
    exhausted: input.exhausted,
    remediation:
      "Set router.httpPort, router.httpsPort, or router.httpFallbacks / router.httpsFallbacks to unused host ports.",
  });

export const classifyAcquisition = (input: ClassifyAcquisitionInput): DirectOrFallback => {
  const httpTryList = input.httpTryList ?? DEFAULT_HTTP_TRY_LIST;
  const httpsTryList = input.httpsTryList ?? DEFAULT_HTTPS_TRY_LIST;
  const bindAddress = input.bindAddress ?? LOOPBACK_HOST;
  const preferredHttp = httpTryList[0] ?? DESIRED_HTTP_PORT;
  const preferredHttps = httpsTryList[0] ?? DESIRED_HTTPS_PORT;
  const httpBind = input.httpBinds?.[preferredHttp] ?? input.http.bind;
  const httpsBind = input.httpsBinds?.[preferredHttps] ?? input.https.bind;
  const httpPort = firstAvailablePort(httpTryList, input.httpBinds, httpBind);
  const httpsPort = firstAvailablePort(httpsTryList, input.httpsBinds, httpsBind);
  if (httpPort === undefined || httpsPort === undefined) {
    throw portsExhausted({
      bindAddress,
      httpTried: httpTryList,
      httpsTried: httpsTryList,
      exhausted: httpPort === undefined ? (httpsPort === undefined ? "both" : "http") : "https",
    });
  }
  return describePortSelection(
    { httpPort, httpsPort },
    { http: httpTryList, https: httpsTryList, bindAddress },
    {
      http: { ...input.http, bind: httpBind },
      https: { ...input.https, bind: httpsBind },
      platform: input.platform,
    },
  );
};

const firstBackendPort = (
  tryList: readonly number[],
  binds: Readonly<Record<number, BindOutcome>> | undefined,
  ownedPorts: ReadonlySet<number> | undefined,
): number | undefined => {
  for (const port of tryList) {
    const outcome = binds?.[port];
    if (outcome === undefined) continue;
    if (outcome.kind === "success") return port;
    if (outcome.kind === "EADDRINUSE" && ownedPorts?.has(port) === true) return port;
  }
  return undefined;
};

export const chooseHelperBindPorts = (input: {
  readonly httpBinds?: Readonly<Record<number, BindOutcome>>;
  readonly httpsBinds?: Readonly<Record<number, BindOutcome>>;
  readonly httpTryList?: readonly number[];
  readonly httpsTryList?: readonly number[];
  readonly ownedPorts?: ReadonlySet<number>;
}): { readonly bindHttpPort: number; readonly bindHttpsPort: number } => {
  const httpTryList = input.httpTryList ?? DEFAULT_BACKEND_HTTP_TRY_LIST;
  const httpsTryList = input.httpsTryList ?? DEFAULT_BACKEND_HTTPS_TRY_LIST;
  const bindHttpPort = firstBackendPort(httpTryList, input.httpBinds, input.ownedPorts);
  const bindHttpsPort = firstBackendPort(httpsTryList, input.httpsBinds, input.ownedPorts);
  if (bindHttpPort === undefined || bindHttpsPort === undefined) {
    let exhausted: "http" | "https" | "both";
    if (bindHttpPort === undefined && bindHttpsPort === undefined) {
      exhausted = "both";
    } else if (bindHttpPort === undefined) {
      exhausted = "http";
    } else {
      exhausted = "https";
    }
    throw portsExhausted({
      bindAddress: LOOPBACK_HOST,
      httpTried: httpTryList,
      httpsTried: httpsTryList,
      exhausted,
    });
  }
  return { bindHttpPort, bindHttpsPort };
};

export type { ForwardProbeRole } from "./port-acquisition-bind.ts";
export { probeBind, probeForward } from "./port-acquisition-bind.ts";
