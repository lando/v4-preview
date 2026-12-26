import { lookup as dnsLookup } from "node:dns/promises";
import { RedirectError } from "@lando/sdk/errors";
import { applyConnectionTarget } from "./connection-target.ts";
import { type DirectHttpTransport, dialPinnedAddresses } from "./direct-http.ts";
import {
  type ResolvedNetworkTrust,
  defaultStoreOmitsHostRoots,
  fetchInitForNetwork,
  resolveNetworkTrustPlan,
  shouldBypassProxy,
} from "./network-trust.ts";
import type { RequestPolicyShape } from "./policy.ts";
import {
  type HopLocality,
  initialRedirectLocality,
  localityFromConnectedAddress,
  resolveInitialHop,
  validateRedirectHop,
} from "./redirect-policy.ts";
import { parseRedirectTarget, prepareRedirectRequest } from "./redirect-request.ts";

export interface HttpTransports {
  readonly fetch: (url: string, init: BunFetchRequestInit) => Promise<Response>;
  readonly direct: DirectHttpTransport;
  readonly lookup?: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly pinDirectRedirects?: boolean;
}

interface RequestNetwork {
  readonly transports: HttpTransports;
  readonly trust: ResolvedNetworkTrust | undefined;
  readonly systemCaPems: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly lookup?: (hostname: string) => Promise<ReadonlyArray<string>>;
  /** Development CA merged only into local HTTPS hops. Does not change proxy policy. */
  readonly localCa?: {
    readonly pem: string;
    readonly isLocalHost: (hostname: string) => boolean;
  };
}

export interface NetworkRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: RequestInit["body"] | undefined;
  readonly redirect?: "follow" | "manual" | "error";
  readonly direct?: RequestPolicyShape["direct"];
  readonly connectionTarget?: RequestPolicyShape["connectionTarget"];
}

const defaultLookup = async (hostname: string): Promise<ReadonlyArray<string>> =>
  (await dnsLookup(hostname, { all: true })).map((entry) => entry.address);

const hostWithPort = (url: URL): string =>
  `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;

export const requestWithNetworkTrust = async (
  request: NetworkRequest,
  network: RequestNetwork,
  signal: AbortSignal,
): Promise<Response> => {
  let url = new URL(request.url);
  let method = request.method ?? "GET";
  const headers = new Headers(request.headers);
  const target = request.connectionTarget;
  applyConnectionTarget(url, headers, target);
  let body = request.body;
  const { transports, systemCaPems, localCa } = network;
  const directHosts = request.direct === true ? [hostWithPort(url)] : [];
  const withDirectHosts = (proxy: ResolvedNetworkTrust["proxy"]): ResolvedNetworkTrust["proxy"] => ({
    ...proxy,
    noProxy: [...proxy.noProxy, ...directHosts],
  });
  const trust =
    network.trust === undefined
      ? undefined
      : { ...network.trust, proxy: withDirectHosts(network.trust.proxy) };
  const lookup = network.lookup ?? transports.lookup ?? defaultLookup;
  const env = network.env ?? process.env;
  const bareProxyTrust: ResolvedNetworkTrust | undefined =
    trust === undefined
      ? {
          proxy: withDirectHosts(
            resolveNetworkTrustPlan({}, { ...env, LANDO_TLS_CA_CERTS: undefined }).proxy,
          ),
          caPems: [],
          trustHost: true,
        }
      : undefined;
  const defaultCa = defaultStoreOmitsHostRoots() && systemCaPems.length > 0 ? systemCaPems : undefined;
  const extraPem = (hop: URL): readonly string[] =>
    hop.protocol === "https:" && localCa !== undefined && localCa.isLocalHost(hop.hostname)
      ? [localCa.pem]
      : [];
  const bareCaFor = (hop: URL): readonly string[] | undefined => {
    const extra = extraPem(hop);
    if (extra.length === 0) return defaultCa;
    return [...systemCaPems, ...extra];
  };
  const trustFor = (hop: URL): ResolvedNetworkTrust | undefined => {
    if (trust === undefined) return undefined;
    const extra = extraPem(hop);
    return extra.length === 0 ? trust : { ...trust, caPems: [...trust.caPems, ...extra] };
  };
  const caFor = (hop: URL): readonly string[] | undefined => {
    const hopTrust = trustFor(hop);
    if (hopTrust === undefined) return bareCaFor(hop);
    if (hopTrust.trustHost && hopTrust.caPems.length === 0) return undefined;
    return hopTrust.trustHost ? [...systemCaPems, ...hopTrust.caPems] : hopTrust.caPems;
  };
  const effectiveProxy = (hop: URL, hopTrust: ResolvedNetworkTrust | undefined): boolean => {
    const proxyTrust = hopTrust ?? bareProxyTrust;
    if (proxyTrust === undefined) return false;
    const proxy = fetchInitForNetwork(hop.href, proxyTrust, systemCaPems).proxy;
    return proxy !== false && proxy !== undefined;
  };
  const canResolveDirectHost =
    transports.pinDirectRedirects === true || network.lookup !== undefined || transports.lookup !== undefined;
  const resolveInitialLocality =
    request.redirect !== "manual" &&
    request.redirect !== "error" &&
    target === undefined &&
    !effectiveProxy(url, trustFor(url)) &&
    canResolveDirectHost;
  let hopLocality: HopLocality;
  let previousLocality: HopLocality;
  let hopAllowlistedMirror = false;
  let pinnedAddresses: ReadonlyArray<string> | undefined;
  if (resolveInitialLocality) {
    const initial = await resolveInitialHop({
      hostname: url.hostname,
      lookup,
      pinDirectRedirects: transports.pinDirectRedirects === true,
    });
    signal.throwIfAborted();
    hopLocality = initial.locality;
    previousLocality = hopLocality;
    pinnedAddresses = initial.pinnedAddresses;
  } else {
    hopLocality = initialRedirectLocality(url.hostname);
    previousLocality = hopLocality;
  }

  for (let redirects = 0; ; redirects += 1) {
    signal.throwIfAborted();
    const hopTrust = trustFor(url);
    const bareCa = bareCaFor(url);
    const resolvedBareProxy =
      bareProxyTrust === undefined
        ? undefined
        : fetchInitForNetwork(url.href, bareProxyTrust, systemCaPems).proxy;
    const bareProxy =
      typeof resolvedBareProxy === "object"
        ? resolvedBareProxy
        : shouldBypassProxy(url.href, directHosts) || redirects > 0
          ? (false as const)
          : undefined;
    const init: BunFetchRequestInit =
      hopTrust === undefined
        ? {
            ...(bareProxy === undefined ? {} : { proxy: bareProxy }),
            ...(bareCa === undefined ? {} : { tls: { ca: [...bareCa] } }),
          }
        : fetchInitForNetwork(url.href, hopTrust, systemCaPems);
    let response: Response;
    if (target !== undefined) {
      response = await transports.direct(url, {
        method,
        headers,
        signal,
        ca: caFor(url),
        body,
        connectionAddress: target.address,
      });
    } else if (pinnedAddresses !== undefined && transports.pinDirectRedirects === true) {
      const dialed = await dialPinnedAddresses(transports.direct, url, {
        method,
        headers,
        signal,
        ca: caFor(url),
        body,
        addresses: pinnedAddresses,
      });
      response = dialed.response;
      hopLocality =
        dialed.connectedAddress === undefined
          ? "public"
          : redirects === 0
            ? initialRedirectLocality(dialed.connectedAddress)
            : localityFromConnectedAddress(previousLocality, dialed.connectedAddress, hopAllowlistedMirror);
    } else {
      response = await transports.fetch(url.href, {
        method,
        headers,
        signal,
        redirect: "manual",
        body,
        ...init,
      });
    }
    const location = response.headers.get("location");
    if (
      ![301, 302, 303, 307, 308].includes(response.status) ||
      location === null ||
      request.redirect === "manual" ||
      target !== undefined
    ) {
      return response;
    }
    await response.body?.cancel();
    if (request.redirect === "error" || redirects === 20) {
      const policyDenied = request.redirect === "error";
      throw new RedirectError({
        reason: policyDenied ? "policy" : "too-many",
        message: policyDenied ? "redirect forbidden by request policy" : "too many redirects",
        urlOrigin: url.origin,
        remediation: policyDenied
          ? "Set redirect to follow or manual if redirects are expected for this request policy."
          : "Break the redirect loop at the origin or set redirect to manual so the client stops following Location hops.",
      });
    }
    const next = parseRedirectTarget(location, url);
    const decision = await validateRedirectHop({
      currentLocality: hopLocality,
      redirectingOrigin: url.origin,
      next,
      trust,
      proxied: effectiveProxy(next, trustFor(next)),
      lookup: canResolveDirectHost ? lookup : undefined,
    });
    previousLocality = hopLocality;
    hopLocality = decision.locality;
    hopAllowlistedMirror = decision.allowlistedMirror;
    pinnedAddresses = decision.pinnedAddresses;
    const nextRequest = prepareRedirectRequest({
      status: response.status,
      method,
      body,
      headers,
      current: url,
      next,
    });
    method = nextRequest.method;
    body = nextRequest.body;
    url = next;
  }
};
