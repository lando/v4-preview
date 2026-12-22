import { dockerHttpBaseUrl, engineEndpointDisplay } from "@lando/sdk/engine-placement";
import type { LandoCommandWarning } from "@lando/sdk/schema";

import { type DockerEndpoint, type DockerEndpointSource, contextUpdate } from "./docker-endpoint.ts";

const TLS_FILES =
  "the directory with the engine's CA and this client's certificate and key (ca.pem, cert.pem, key.pem)";

/** What to change for the source that selected the endpoint; platform sockets are never plaintext TCP. */
const remediationFor = (source: DockerEndpointSource): string | undefined => {
  switch (source.kind) {
    case "DOCKER_HOST":
      return `Set DOCKER_HOST to a local socket, or set DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH to ${TLS_FILES}.`;
    case "option":
      return `Pass the docker provider a local socket, or set DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH to ${TLS_FILES}.`;
    case "context":
      return `Select a Docker context whose endpoint is a local socket, or add TLS material to this one with ${contextUpdate(source.name, false)}.`;
    case "LANDO_TEST_DOCKER_SOCKET":
    case "LANDO_TEST_WINDOWS_DOCKER_SOCKET":
      return `Set ${source.kind} to a local socket.`;
    case "LANDO_DOCKER_DESKTOP":
    case "default":
      return undefined;
  }
};

// Reads `tcp://` as the client dials it and never resolves a name, so a name that `/etc/hosts` maps
// to loopback still warns. Unspecified addresses, `localhost.`, and names under `.localhost` warn
// too: none proves the traffic stays on this machine.
const isLoopbackHostname = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "[::1]" ||
  /^127(?:\.\d+){3}$/u.test(hostname) ||
  /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(hostname);

/**
 * The warning for unencrypted TCP to an address other than this machine's loopback. Lando still
 * connects, as the Docker CLI does; anyone who can reach that address controls the engine.
 */
export const plaintextEndpointWarning = ({
  host,
  source,
  transport,
}: DockerEndpoint): LandoCommandWarning | undefined => {
  if (transport.kind !== "plain") return undefined;
  const hostname = URL.parse(dockerHttpBaseUrl(host))?.hostname;
  const remediation = remediationFor(source);
  if (hostname === undefined || isLoopbackHostname(hostname) || remediation === undefined) return undefined;
  // The endpoint can carry credentials or a secret proxy prefix; report its redacted spelling.
  const endpoint = engineEndpointDisplay(host);
  return {
    code: "LANDO_DOCKER_PLAINTEXT_ENDPOINT",
    message: `Lando reaches the Docker engine at ${endpoint} over unencrypted TCP. Anyone who can reach that address can control the engine and the machine it runs on.`,
    remediation,
    context:
      source.kind === "context"
        ? { endpoint, source: "context", contextName: source.name }
        : { endpoint, source: source.kind },
  };
};
