import {
  type AppPlanBase,
  type LandoCommandWarning,
  planAppIdentity,
} from "@lando/sdk/schema";
import { derivedServiceSource } from "../planner/derived-source.ts";
import { buildAppKind } from "../services/build-app-kind.ts";

type ProcessUserChangedWarning = Extract<
  LandoCommandWarning,
  { code: "LANDO_PROCESS_USER_CHANGED" }
>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const scheduleParent = (service: AppPlanBase["services"][string]): string | undefined => {
  const stamp = service.provenance?.clonedBy;
  return isRecord(stamp) && stamp.feature === "schedule.compile" && typeof stamp.from === "string"
    ? stamp.from
    : undefined;
};

const remediation = (service: AppPlanBase["services"][string]): string => {
  const name = String(service.name);
  const scheduled = scheduleParent(service);
  if (scheduled !== undefined)
    return `If this job needs root, set user: root on the job in services.${scheduled}.schedule. Setting services.${scheduled}.user changes the parent and its other jobs too.`;
  const source = derivedServiceSource(service);
  if (source !== undefined)
    return `Setting services.${source}.user: root changes the source and its derived workers together; a from: worker cannot set its own user:. To give this worker a different identity, define it as a standalone service with its own user:.`;
  return `If this command needs root, set services.${name}.user: root.`;
};

/**
 * Warnings for services whose main-process identity the current plan realizes
 * as the project user while the applied baseline used the image default.
 * Only the slice being applied is compared; unchanged or explicit-user
 * identities, first creates, and other app kinds warn nothing.
 */
export const selectProcessUserChangedWarnings = (
  plan: AppPlanBase,
  baseline: AppPlanBase | undefined,
): readonly ProcessUserChangedWarning[] => {
  if (baseline === undefined || buildAppKind(plan) !== "user") return [];
  if (
    plan.id !== baseline.id ||
    plan.provider !== baseline.provider ||
    planAppIdentity(plan).appRoot !== planAppIdentity(baseline).appRoot
  )
    return [];
  const warnings: ProcessUserChangedWarning[] = [];
  for (const service of Object.values(plan.services)) {
    const previous = baseline.services[service.name];
    const previousSource = previous?.processUser?.source;
    if (previousSource !== "image") continue;
    const current = service.processUser;
    if (current?.source !== "project-user") continue;
    warnings.push({
      code: "LANDO_PROCESS_USER_CHANGED",
      message: `Service \`${service.name}\` will start as \`${current.user}\` (project user) instead of using the image's default user. Existing files keep their owners.`,
      remediation: remediation(service),
      context: {
        service: String(service.name),
        from: "image",
        to: current.user,
      },
    });
  }
  return warnings;
};

