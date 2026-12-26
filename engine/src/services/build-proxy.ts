import {
  type NetworkTrustPlan,
  isLexicalLoopbackHost,
  resolveNetworkTrustPlan,
} from "@lando/sdk/network-trust";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import type { ConfigService } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import { hostConfigReadPolicy } from "./config.ts";
import { containerNoProxy } from "./no-proxy.ts";
import { parseProxyUrl } from "./service-proxy.ts";

export interface BuildProxy {
  /** The proxy image builds use, or undefined when none is configured that a build can reach. */
  readonly proxy?: NetworkTrustPlan["proxy"];
  /** Hosts of configured proxies that only this machine can reach, so builds go without them. */
  readonly unreachable: readonly string[];
}

const SCHEMES = ["http", "https"] as const;

/**
 * Resolves the configured proxy when a build runs. It never enters the plan, so its credentials
 * cannot reach the plan cache, applied state, or a build key, and changing it rebuilds nothing.
 */
export const resolveBuildProxy = Effect.fnUntraced(function* (
  config: Context.Service.Shape<typeof ConfigService> | undefined,
): Effect.fn.Return<BuildProxy> {
  if (config === undefined) return { unreachable: [] };
  const outboundProxy = yield* config.get("outboundProxy");
  const env = (yield* hostConfigReadPolicy)?.env ?? process.env;
  // Planning already read and reported the CA list; only the proxy matters here.
  const { proxy } = resolveNetworkTrustPlan({ outboundProxy }, { ...env, LANDO_TLS_CA_CERTS: undefined });
  const reachable: { http?: string; https?: string } = {};
  const unreachable = new Set<string>();
  for (const scheme of SCHEMES) {
    const url = proxy[scheme];
    if (url === undefined) continue;
    const parsed = parseProxyUrl(url);
    if (parsed !== undefined && isLexicalLoopbackHost(parsed.hostname)) {
      unreachable.add(parsed.host);
    } else {
      reachable[scheme] = url;
    }
  }
  return {
    ...(reachable.http === undefined && reachable.https === undefined
      ? {}
      : { proxy: { ...reachable, noProxy: containerNoProxy(proxy.noProxy) } }),
    unreachable: [...unreachable],
  };
});

export const buildProxyUnreachableWarning = (hosts: readonly string[]): LandoCommandWarning => ({
  code: "LANDO_BUILD_PROXY_UNREACHABLE",
  message: `Image builds ran without the configured proxy at ${hosts.join(" and ")}, because a build container cannot be assumed to reach that address.`,
  remediation:
    "Make the proxy listen on this machine's LAN address or on all interfaces, not only on loopback, then set `outboundProxy.http` and `outboundProxy.https` to that LAN address. Builds use the address as it is, and Lando gives services one that reaches the same proxy. If builds need no proxy, ignore this warning.",
  context: { proxy: hosts.join(",") },
});
