import type { ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { runtimeRemediation } from "@lando/container-runtime/transport";

export const LANDO_CTX_BASE = {
  providerId: "lando",
  remediation: `${runtimeRemediation} Run \`lando setup\` if the runtime is not installed or healthy.`,
  pullNetworkRemediation:
    "Lando's runtime could not make a trusted connection to the registry. In Lando config, set `tls.ca.certs` if a company certificate authority signs the connection, `outboundProxy` if this network needs a proxy, or `registryMirrors` if you pull through a mirror, then retry. The runtime picks up the change without stopping your containers.",
} as const;

export const LANDO_CTX: ProviderErrorContext = { ...LANDO_CTX_BASE, env: {} };

export const providerContextForEnv = (env: ProviderErrorContext["env"]): ProviderErrorContext => ({
  ...LANDO_CTX_BASE,
  env,
  redactor: standaloneSecretsRedactor(env),
});
