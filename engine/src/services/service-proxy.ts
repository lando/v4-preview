import { networkInterfaces } from "node:os";
import { type NetworkTrustPlan, isLexicalLoopbackHost } from "@lando/sdk/network-trust";
import type { ProviderCapabilities } from "@lando/sdk/schema";
import { Context, Effect } from "effect";
import { HOST_INTERNAL_ALIAS } from "../subsystems/networking.ts";

/** Reads this machine's addresses that rootless Podman gives its containers too. */
export type ReadContainerSharedAddresses = Effect.Effect<readonly string[]>;

/** The interface of the first IPv4 default route in `/proc/net/route`. */
const defaultRouteInterface = (table: string): string | undefined =>
  table
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .find((fields) => fields[1] === "00000000" && fields[7] === "00000000")?.[0];

// Rootless Podman's network helper, pasta, copies the addresses of the interface with the first default
// route into the containers' namespace. Connecting to one of them there never leaves the namespace.
const readFromHost: ReadContainerSharedAddresses = Effect.promise(async () => {
  const table = await Bun.file("/proc/net/route")
    .text()
    .catch(() => "");
  const name = defaultRouteInterface(table);
  return name === undefined ? [] : (networkInterfaces()[name] ?? []).map(({ address }) => address);
});

export const ContainerSharedAddresses = Context.Reference<ReadContainerSharedAddresses>(
  "@lando/engine/ContainerSharedAddresses",
  { defaultValue: () => readFromHost },
);

/** A proxy variable may hold just `host:port`, which clients read as an HTTP proxy. */
export const parseProxyUrl = (
  value: string,
): { readonly host: string; readonly hostname: string } | undefined => {
  const url = value.includes("://") ? value : `http://${value}`;
  if (!URL.canParse(url)) return undefined;
  const { host, hostname } = new URL(url);
  return { host, hostname: hostname.replace(/^\[|\]$/gu, "") };
};

// Edits the text instead of serializing a URL, which drops a default port that curl then replaces with 1080.
const withHost = (url: string, host: string): string => {
  const scheme = url.indexOf("://");
  const authority = scheme === -1 ? 0 : scheme + 3;
  const path = url.slice(authority).search(/[/?#]/u);
  const end = path === -1 ? url.length : authority + path;
  const start = Math.max(authority, url.lastIndexOf("@", end - 1) + 1);
  const port = url.indexOf(":", url[start] === "[" ? url.indexOf("]", start) : start);
  return url.slice(0, start) + host + url.slice(port === -1 || port > end ? end : port);
};

/**
 * The proxy as a service has to address it. A loopback address means the container itself there, so
 * it becomes the host alias, and so does an address of this machine that rootless Podman's containers
 * share. Every other address is left alone: a container reaches this machine's remaining addresses
 * directly, and the alias might not reach a proxy that listens on one of them only.
 */
export const serviceProxy = Effect.fnUntraced(function* (
  proxy: NetworkTrustPlan["proxy"],
  capabilities: Pick<ProviderCapabilities, "hostReachability" | "projectUserMapping">,
): Effect.fn.Return<NetworkTrustPlan["proxy"]> {
  const urls = [proxy.http, proxy.https].filter((url) => url !== undefined);
  // Without host reachability a service gets no alias to use.
  if (urls.length === 0 || capabilities.hostReachability === "none") return proxy;
  // Only rootless Podman on Linux declares this mapping.
  const shared =
    capabilities.projectUserMapping === "userns-keep-id" ? yield* yield* ContainerSharedAddresses : [];
  const address = (url: string): string => {
    const host = parseProxyUrl(url)?.hostname;
    return host !== undefined && (isLexicalLoopbackHost(host) || shared.includes(host))
      ? withHost(url, HOST_INTERNAL_ALIAS)
      : url;
  };
  return {
    ...proxy,
    ...(proxy.http === undefined ? {} : { http: address(proxy.http) }),
    ...(proxy.https === undefined ? {} : { https: address(proxy.https) }),
  };
});
