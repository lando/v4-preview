import { systemDatabaseRefusal } from "@lando/sdk/database-creds";
import { type AppPlanBase, ConfigLintRule, type ConfigLintViolation } from "@lando/sdk/schema";

/**
 * Reports a database service whose `creds.database` names a system database of its family. Lando
 * never defaults to one, so the name is authored; the refusal owns the message and remediation.
 */
export const systemDatabaseLintFindings = (plan: Pick<AppPlanBase, "services">): ConfigLintViolation[] =>
  Object.values(plan.services).flatMap((service) => {
    const connection = service.connection;
    if (connection === undefined) return [];
    const refusal = systemDatabaseRefusal({
      family: connection.family,
      service: String(service.name),
      database: connection.creds.database,
    });
    if (refusal === undefined) return [];
    return [
      {
        rule: ConfigLintRule.ServiceSystemDatabase,
        severity: "error",
        path: ["services", String(service.name), "creds", "database"],
        message: refusal.message,
        suggestion: refusal.remediation,
        scopes: ["effective"],
      },
    ];
  });
