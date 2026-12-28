import type { LandofileValidationError } from "@lando/sdk/errors";
import {
  type BuildSecretPlan,
  type LandofileShape,
  SECRET_FILE_NAME_PATTERN,
  type ServiceConfig,
} from "@lando/sdk/schema";
import { isComposeBuild } from "../services/compose-build-artifact.ts";
import type { MountAuthoringContext } from "./authored-mount-entry.ts";
import {
  type SecretIssue,
  grantPermissions,
  grantedSecret,
  validationError,
} from "./authored-secret-files.ts";
import { normalizeBuildScripts } from "./extensions.ts";

/** Lower a service's `build.secrets` grants, sorted by id, without reading any source. */
export const compileBuildSecrets = (
  context: Pick<MountAuthoringContext, "appRoot" | "serviceName">,
  definitions: LandofileShape["secrets"],
  build: ServiceConfig["build"],
): readonly BuildSecretPlan[] | LandofileValidationError => {
  if (build?.secrets === undefined || build.secrets.length === 0) return [];
  const root = ["services", context.serviceName, "build", "secrets"];
  const plans: BuildSecretPlan[] = [];
  const issues: SecretIssue[] = [];
  if (!isComposeBuild(build) && normalizeBuildScripts(build.artifact).length === 0)
    issues.push({
      path: root,
      message: `Service ${context.serviceName} has build.secrets, but nothing builds an image that could read them.`,
      suggestion: `Add a step to services.${context.serviceName}.build.artifact or a Dockerfile build. To read a secret in build.app or build.prepare, list it under services.${context.serviceName}.secrets instead.`,
    });
  for (const [index, grant] of build.secrets.entries()) {
    const path = [...root, index];
    const granted = grantedSecret(context, definitions, grant, path);
    if (granted === undefined) continue;
    if ("message" in granted) {
      issues.push(granted);
      continue;
    }
    const id = grant.target ?? granted.name;
    const layout = grantPermissions(grant, path);
    if (!("mode" in layout)) issues.push(...layout);
    if (!SECRET_FILE_NAME_PATTERN.test(id))
      issues.push({
        path: [...path, "target"],
        message: `Invalid build secret id ${JSON.stringify(id)}.`,
        suggestion:
          "A build secret's target is its id, not a path. Use only letters, digits, dots, underscores, and hyphens; build.artifact steps read it at /run/secrets/<id>.",
      });
    else if (plans.some((plan) => plan.id === id))
      issues.push({
        path,
        message: `Service ${context.serviceName} has more than one build secret with the id ${id}.`,
        suggestion: "Give each build secret its own target.",
      });
    if ("mode" in layout) plans.push({ ...granted, id, ...layout });
  }
  return validationError(context, issues) ?? plans.sort((left, right) => (left.id < right.id ? -1 : 1));
};
