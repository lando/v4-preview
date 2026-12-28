import { hasReadOnlyRoot, targetCovers } from "@lando/container-runtime/secret-file-targets";
import { CapabilityError } from "@lando/sdk/errors";
import type { ProviderCapabilities, ServicePlan } from "@lando/sdk/schema";
import { type CapabilityContext, capabilityRemediation } from "./compose-capabilities.ts";

export type SecretFileService = Pick<ServicePlan, "name" | "extensions" | "mounts" | "secretFiles">;

/** What stops this provider from delivering the service's secret files, and what the author can drop. */
const obstacle = (service: SecretFileService, capabilities: ProviderCapabilities) => {
  const support = capabilities.secretFiles ?? "none";
  if ((service.secretFiles?.length ?? 0) === 0 || support === "any-root") return undefined;
  if (support === "none")
    return { reason: "cannot deliver secret files", removal: `Remove secrets from service ${service.name}` };
  if (hasReadOnlyRoot(service))
    return {
      reason: "cannot write secret files into a read-only root filesystem",
      removal: `Remove read_only from service ${service.name}`,
    };
  for (const { target } of service.secretFiles ?? []) {
    const tmpfs = service.mounts.find(
      (mount) => mount.type === "tmpfs" && targetCovers(mount.target, target),
    );
    if (tmpfs !== undefined)
      return {
        reason: `cannot write ${target} beneath the tmpfs at ${tmpfs.target}`,
        removal: `Move the secret or the tmpfs in service ${service.name}`,
      };
  }
  return undefined;
};

/** Refusals for services whose secret files the provider would drop, hide, or fail to write. */
export const secretFileCapabilityErrors = (
  context: CapabilityContext,
  services: Readonly<Record<string, SecretFileService>>,
): readonly CapabilityError[] =>
  Object.values(services).flatMap((service) => {
    const found = obstacle(service, context.capabilities);
    if (found === undefined) return [];
    return [
      new CapabilityError({
        message: `Provider ${String(context.provider)} ${found.reason}, which service ${service.name} uses.`,
        service: String(service.name),
        key: "secrets",
        feature: "secret files",
        capability: "secretFiles",
        providerId: String(context.provider),
        remediation: capabilityRemediation(
          { ...context, capabilities: { ...context.capabilities, providerExtensions: [] } },
          found.removal,
          (alternative) => obstacle(service, alternative) === undefined,
        ),
      }),
    ];
  });
