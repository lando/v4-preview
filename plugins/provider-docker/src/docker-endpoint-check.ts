import { dockerHttpBaseUrl, engineEndpointDisplay } from "@lando/sdk/engine-placement";
import type { PluginDoctorCheckContribution, PluginDoctorReport } from "@lando/sdk/plugins";
import { Effect, Result } from "effect";

import {
  type DockerEndpointSource,
  resolveDockerHost,
  unsupportedEndpointDetails,
} from "./docker-endpoint.ts";

const sourceContext = (source: DockerEndpointSource): Record<string, string> =>
  source.kind === "context" ? { source: "context", contextName: source.name } : { source: source.kind };

const sourceLabel = (source: DockerEndpointSource): string =>
  source.kind === "context" ? `Docker context ${source.name}` : source.kind;

// Normalize TCP as the client does. Unlike redirect filtering, keep warnings for
// unspecified addresses and names under .localhost. Never resolve DNS here.
const isRemoteHttp = (host: string): boolean => {
  const url = URL.parse(dockerHttpBaseUrl(host));
  if (url?.protocol !== "http:") return false;
  const name = url.hostname;
  return !(
    name === "localhost" ||
    name === "localhost." ||
    name === "[::1]" ||
    /^127(?:\.\d+){3}$/u.test(name) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(name)
  );
};

const plaintextAdvice = (source: DockerEndpointSource): string => {
  const action =
    source.kind === "context"
      ? "Use a local socket or select a Docker context with verified TLS and client certificates."
      : "Use a local socket or set DOCKER_TLS_VERIFY=1 and point DOCKER_CERT_PATH at the directory containing ca.pem, cert.pem and key.pem.";
  return `Plaintext Docker traffic can expose control of the host. ${action}`;
};

const endpointReport = (input: Parameters<PluginDoctorCheckContribution["run"]>[0]): PluginDoctorReport =>
  Result.match(resolveDockerHost({ platform: input.platform, env: input.env }), {
    onSuccess: ({ host, source, transport }) => {
      const endpoint = engineEndpointDisplay(host);
      const kind =
        transport.kind === "tls" ? "tls-material" : host.startsWith("https://") ? "system-ca" : "plain";
      const warn = kind === "plain" && isRemoteHttp(host);
      return {
        name: "docker-endpoint",
        status: warn ? "warn" : "pass",
        severity: warn ? "warn" : "info",
        runtimeStatus: `${endpoint} (${sourceLabel(source)})`,
        context: { endpoint, ...sourceContext(source), transport: kind },
        solutions: warn ? [{ kind: "manual", description: plaintextAdvice(source) }] : [],
      };
    },
    onFailure: (error) => ({
      name: "docker-endpoint",
      status: "fail",
      severity: "error",
      runtimeStatus: error.message,
      context: { ...unsupportedEndpointDetails(error), reason: error.reason },
      solutions: [{ kind: "manual", description: error.remediation }],
    }),
  });

/** Reports which Docker endpoint the docker provider resolves and why. */
export const dockerEndpointCheck: PluginDoctorCheckContribution = {
  id: "docker-endpoint",
  run: Effect.fn("DockerEndpointCheck.run")((input) =>
    Effect.sync(() => (input.providerId === "docker" ? [endpointReport(input)] : [])),
  ),
};
