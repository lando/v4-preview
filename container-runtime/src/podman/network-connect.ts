import type { EngineHttpRequest, EngineHttpResponse } from "../engine-api.ts";

/**
 * Compat network connect, which both Docker and Podman accept: one container and its aliases on that
 * network. It never requests an address: engines persist a requested address on the container and
 * ask for it again at every start, which another container may hold by then.
 */
export const networkConnectRequest = (
  network: string,
  container: string,
  aliases: ReadonlyArray<string>,
): EngineHttpRequest => ({
  method: "POST",
  path: `/networks/${encodeURIComponent(network)}/connect`,
  body: { Container: container, EndpointConfig: { Aliases: aliases } },
});

/** Whether a connect response leaves the container attached, including an attachment that already existed. */
export const isNetworkConnected = (response: EngineHttpResponse): boolean =>
  response.status === 200 ||
  response.status === 201 ||
  response.status === 204 ||
  response.status === 409 ||
  (response.status === 403 &&
    /already\s+(exists|connected)|endpoint.*exists|same name/iu.test(response.body));

export const networkDisconnectRequest = (network: string, container: string): EngineHttpRequest => ({
  method: "POST",
  path: `/networks/${encodeURIComponent(network)}/disconnect`,
  body: { Container: container },
});

/**
 * Whether a disconnect response leaves the container off the network, including one that never
 * joined it. Engines report "not connected" with an error status (Podman uses 500), so the body is
 * read only on an error status.
 */
export const isNetworkDisconnected = (response: EngineHttpResponse): boolean =>
  response.status === 200 ||
  response.status === 204 ||
  response.status === 404 ||
  (response.status >= 400 &&
    /not\s+connected|is not attached|no such (container|network)/iu.test(response.body));
