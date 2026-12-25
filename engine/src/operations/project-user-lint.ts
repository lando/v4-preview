import { type AppPlanBase, ConfigLintRule, type ConfigLintViolation } from "@lando/sdk/schema";
import { serviceConfigOwners } from "./service-config-owners.ts";

/**
 * Reports a project user the plan deliberately did not realize. Lint stays
 * quiet for not-applicable services and for a plain unresolved identity; an
 * opt-out and an unsupported provider are choices or limits the author can act on.
 */
export const projectUserLintFindings = (plan: AppPlanBase): ConfigLintViolation[] =>
  serviceConfigOwners(plan.services, { includeGeneratedClones: true }).flatMap((service) => {
    const explanation = service.projectUserExplanation;
    if (explanation === undefined) return [];
    if (explanation.state !== "opted-out" && explanation.state !== "provider-unsupported") return [];
    return [
      {
        rule: ConfigLintRule.ServiceProjectUser,
        reason: explanation.state,
        severity: "warning" as const,
        path: ["services", String(service.name), "projectUser"],
        message: explanation.detail,
        scopes: ["effective"],
        suggestion:
          explanation.state === "opted-out"
            ? "Remove projectUser: false to let Lando use the service type's project user."
            : "Files this service writes stay owned by its container identity on this provider; use a provider that maps one container id to the host user, or set projectUser: false to acknowledge it.",
      },
    ];
  });
