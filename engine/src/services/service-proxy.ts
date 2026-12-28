import { networkInterfaces } from "node:os";
import {
  type NetworkTrustPlan,
  isLexicalLoopbackHost,
  parseProxyUrl,
  proxyUrlWithHost,
} from "@lando/sdk/network-trust";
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
      ? proxyUrlWithHost(url, HOST_INTERNAL_ALIAS)
      : url;
  };
  return {
    ...proxy,
    ...(proxy.http === undefined ? {} : { http: address(proxy.http) }),
    ...(proxy.https === undefined ? {} : { https: address(proxy.https) }),
  };
});
