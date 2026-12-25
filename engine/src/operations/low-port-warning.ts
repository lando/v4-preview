import { type AppPlanBase, type LandoCommandWarning, groupLogicalEndpoints } from "@lando/sdk/schema";

type LowPortWarning = Extract<LandoCommandWarning, { code: "LANDO_NONROOT_LOW_PORT_UNVERIFIED" }>;

export const selectLowPortWarnings = (plan: AppPlanBase): readonly LowPortWarning[] =>
  Object.values(plan.services).flatMap((service) => {
    const identity = service.processUser;
    if (identity.source === "image") return [];
    const user = identity.user;
    if (user.length === 0 || /^(?:root|0+)(?::|$)/u.test(user)) return [];
    const ports = new Set(groupLogicalEndpoints(service.endpoints).map((endpoint) => endpoint.port));
    return [...ports]
      .filter((port) => port < 1024)
      .map(
        (port): LowPortWarning => ({
          code: "LANDO_NONROOT_LOW_PORT_UNVERIFIED",
          message: `Service ${service.name} declares container port ${port} as ${user} on ${plan.provider}; low-port permission is unverified.`,
          remediation:
            "If this account is non-root, use an unprivileged listen port (for PHP, port: 8080) or verify runtime bind permission.",
          context: {
            service: service.name,
            provider: plan.provider,
            user,
            port: String(port),
            policy: "unknown",
          },
        }),
      );
  });
