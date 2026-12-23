import { ProxySetupError, RouterPortsExhausted } from "@lando/sdk/errors";
import {
  DEFAULT_ROUTER_HTTPS_PORTS,
  DEFAULT_ROUTER_HTTP_PORTS,
  routerPortPairIssues,
} from "@lando/sdk/schema";
import type { BindOutcome } from "./port-acquisition-types.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";

export interface PreferredPortSources {
  readonly http: string;
  readonly https: string;
}

export const preferredPortSources = (
  { router, routerPin }: Pick<TraefikProxyDependencies, "router" | "routerPin">,
  preferred: { readonly http: number; readonly https: number },
): PreferredPortSources => {
  const source = (key: "httpPort" | "httpsPort", port: number) =>
    routerPin?.[key] === port ? "Landofile" : router?.[key] === port ? "global config" : "default";
  return { http: source("httpPort", preferred.http), https: source("httpsPort", preferred.https) };
};

export const preferredPortPairError = (
  pair: { readonly httpPort: number; readonly httpsPort: number },
  sources?: PreferredPortSources,
): ProxySetupError | undefined => {
  const issues = routerPortPairIssues(pair);
  if (issues.length === 0) return undefined;
  const origin =
    sources === undefined
      ? ""
      : ` (router.httpPort from ${sources.http}; router.httpsPort from ${sources.https})`;
  return new ProxySetupError({
    message: `${issues.map((issue) => issue.message).join(" ")}${origin}`,
    proxyId: "traefik",
    remediation:
      "Set router.httpPort and router.httpsPort to distinct ports, without using 443 for HTTP or 80 for HTTPS.",
  });
};

const availablePorts = (
  tryList: readonly number[],
  binds: Readonly<Record<number, BindOutcome>> | undefined,
  preferredBind: BindOutcome,
): readonly number[] =>
  tryList.filter(
    (port, index) => (binds?.[port] ?? (index === 0 ? preferredBind : undefined))?.kind === "success",
  );

export type SelectedPortPair =
  | { readonly kind: "selected"; readonly httpPort: number; readonly httpsPort: number }
  | { readonly kind: "exhausted"; readonly exhausted: "http" | "https" | "both" };

/**
 * Picks the first free pair that can work together. HTTP leaves HTTPS's
 * preferred port for last. The try lists stay whole: they are the persisted
 * fingerprint that decides reuse.
 */
export const selectAvailablePortPair = (input: {
  readonly httpTryList: readonly number[];
  readonly httpsTryList: readonly number[];
  readonly httpBinds: Readonly<Record<number, BindOutcome>> | undefined;
  readonly httpsBinds: Readonly<Record<number, BindOutcome>> | undefined;
  readonly preferredHttpBind: BindOutcome;
  readonly preferredHttpsBind: BindOutcome;
}): SelectedPortPair => {
  const preferredHttps = input.httpsTryList[0];
  const http = availablePorts(input.httpTryList, input.httpBinds, input.preferredHttpBind)
    .filter((port) => port !== DEFAULT_ROUTER_HTTPS_PORTS[0])
    .toSorted((a, b) => Number(a === preferredHttps) - Number(b === preferredHttps));
  const https = availablePorts(input.httpsTryList, input.httpsBinds, input.preferredHttpsBind).filter(
    (port) => port !== DEFAULT_ROUTER_HTTP_PORTS[0],
  );
  for (const httpPort of http) {
    const httpsPort = https.find((port) => port !== httpPort);
    if (httpsPort !== undefined) return { kind: "selected", httpPort, httpsPort };
  }
  if (http.length > 0) return { kind: "exhausted", exhausted: "https" };
  return { kind: "exhausted", exhausted: https.length > 0 ? "http" : "both" };
};

export const portsExhausted = (input: {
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
