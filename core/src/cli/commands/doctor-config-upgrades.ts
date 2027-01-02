import { listAppConfigUpgrades } from "@lando/engine/operations/app-config-upgrade";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { configUpgradeChangeText } from "./app-config-upgrade";
import type { DoctorFinding, DoctorSectionResult } from "./doctor-contract";
import { resolveSecretsRedactor } from "./secrets-redactor";

const name = "config-upgrade";

/** A Landofile or plugin that cannot be read skips the section instead of failing the report. */
export const configUpgradeFindings = (redact: (value: string) => string) =>
  listAppConfigUpgrades().pipe(
    Effect.map((upgrades): DoctorSectionResult => {
      if (upgrades.length === 0)
        return { checks: [{ name, status: "pass", severity: "info", context: {}, solutions: [] }] };
      return {
        checks: upgrades.map((upgrade): DoctorFinding => {
          const { id, reason, docsUrl, status, conflictsWith, command } = upgrade;
          const pending = status === "pending";
          return {
            name,
            subject: id,
            status: pending ? "warn" : "pass",
            severity: pending ? "warn" : "info",
            context: {
              status,
              changes: upgrade.changes.map(configUpgradeChangeText),
              ...(conflictsWith === undefined ? {} : { conflictsWith }),
              ...(docsUrl === undefined ? {} : { docsUrl }),
            },
            solutions: [{ kind: "manual", description: reason, command }],
          };
        }),
      };
    }),
    Effect.catch((error) =>
      Effect.gen(function* () {
        // The message can quote a Landofile value that came from the environment.
        const { redactor } = yield* resolveSecretsRedactor({ hostEnv: (yield* CliInvocation).env });
        const reason = redact(redactor.redactString(error.message));
        const skipped: DoctorSectionResult = { checks: [], skipped: [{ check: name, reason }] };
        return skipped;
      }),
    ),
  );
