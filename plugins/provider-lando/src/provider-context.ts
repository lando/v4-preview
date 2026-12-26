import type { ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { runtimeRemediation } from "@lando/container-runtime/transport";
import { type HostPlatform, hostPlatformFamily } from "@lando/sdk/schema";

export const LANDO_CTX_BASE = {
  providerId: "lando",
  remediation: `${runtimeRemediation} Run \`lando setup\` if the runtime is not installed or healthy.`,
  pullNetworkRemediation:
    "Lando's runtime could not make a trusted connection to the registry. In Lando config, set `tls.ca.certs` if a company certificate authority signs the connection, `outboundProxy` if this network needs a proxy, or `registryMirrors` if you pull through a mirror, then retry. The runtime picks up the change without stopping your containers.",
} as const;

/**
 * How to restart the managed runtime once it stops answering. `lando setup` replaces an unresponsive
 * Linux service, but it only starts a Podman machine that is stopped, so a stuck machine is stopped first.
 */
export const managedSilentRemediation = (runtime: {
  readonly platform: HostPlatform;
  readonly podmanBin: string;
  readonly machineName: string;
}): string => {
  const family = hostPlatformFamily(runtime.platform);
  if (family === "linux")
    return "Run `lando setup` to restart the Lando runtime, then try again. If setup can't stop the stuck runtime, restart your computer first.";
  const quoted = /\s/u.test(runtime.podmanBin);
  // PowerShell prints a quoted path instead of running it unless `&` comes first; other shells reject that `&`.
  const powershell = quoted && family === "win32";
  const command = `${powershell ? "& " : ""}${quoted ? `"${runtime.podmanBin}"` : runtime.podmanBin} machine stop ${runtime.machineName}`;
  return `Stop the Lando runtime's virtual machine with \`${command}\`${powershell ? " in PowerShell" : ""}, then run \`lando setup\` to start it again. If the machine won't stop, restart your computer first.`;
};

export const LANDO_CTX: ProviderErrorContext = { ...LANDO_CTX_BASE, env: {} };

export const providerContextForEnv = (env: ProviderErrorContext["env"]): ProviderErrorContext => ({
  ...LANDO_CTX_BASE,
  env,
  redactor: standaloneSecretsRedactor(env),
});
