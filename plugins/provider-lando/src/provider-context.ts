import type { ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { runtimeRemediation } from "@lando/container-runtime/transport";

export const LANDO_CTX_BASE = {
  providerId: "lando",
  remediation: `${runtimeRemediation} Run \`lando setup\` if the runtime is not installed or healthy.`,
} as const;

export const LANDO_CTX: ProviderErrorContext = { ...LANDO_CTX_BASE, env: {} };

export const providerContextForEnv = (env: ProviderErrorContext["env"]): ProviderErrorContext => ({
  ...LANDO_CTX_BASE,
  env,
  redactor: standaloneSecretsRedactor(env),
});
