import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import { containerHelperBindSource } from "./container-helper.ts";
import { dataRootLabels } from "./data-root-labels.ts";
import { environmentKind } from "./environment-values.ts";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  CREATE_CONFIG_LABEL,
  HELPER_SOURCE_LABEL,
  PARKED_LABEL,
  PROVIDER_LABEL,
  REDACTED_ENV_LABEL,
  SCRATCH_ID_LABEL,
  SECRET_FILES_LABEL,
  SERVICE_LABEL,
  containerIntegrationLabels,
  scratchLabelsForPlan,
} from "./labels.ts";

export interface ServiceCreateLabels {
  /** Every label the request carries except the fingerprint, in request order. */
  readonly planned: Readonly<Record<string, string>>;
  /**
   * Authored label names whose authored value reaches the request. An authored name Lando also
   * sets, or strips as its own, is Lando's.
   */
  readonly user: ReadonlyArray<string>;
}

/**
 * Labels an author cannot set. An authored one would misreport an ordinary container as parked,
 * vouch for a helper mount Lando never requested, or misname the variables or files that hold secrets.
 */
const LANDO_ONLY_LABELS: ReadonlySet<string> = new Set([
  PARKED_LABEL,
  HELPER_SOURCE_LABEL,
  REDACTED_ENV_LABEL,
  SECRET_FILES_LABEL,
]);

/** Sorted, so reordering the environment does not replace the container. */
const secretEnvironmentNames = (service: ServicePlan): ReadonlyArray<string> =>
  Object.entries(service.environment)
    .filter(([, value]) => {
      const kind = environmentKind(value);
      return kind === "secret" || kind === "secret-text";
    })
    .map(([name]) => name)
    .sort();

/** Which of a container's variables and files hold secrets, so output is masked when no plan says so. */
export const secretLabels = (service: ServicePlan): Readonly<Record<string, string>> => {
  const names = secretEnvironmentNames(service);
  const files = (service.secretFiles ?? []).map(({ target }) => target).sort();
  return {
    ...(names.length === 0 ? {} : { [REDACTED_ENV_LABEL]: JSON.stringify(names) }),
    ...(files.length === 0 ? {} : { [SECRET_FILES_LABEL]: JSON.stringify(files) }),
  };
};

const authoredLabels = (service: ServicePlan): Record<string, string> => {
  const compose = service.extensions.compose;
  const labels =
    typeof compose === "object" && compose !== null && !Array.isArray(compose) && "labels" in compose
      ? compose.labels
      : undefined;
  return typeof labels === "object" && labels !== null && !Array.isArray(labels)
    ? Object.fromEntries(
        Object.entries(labels).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && !LANDO_ONLY_LABELS.has(entry[0]),
        ),
      )
    : {};
};

export const serviceCreateLabels = (
  plan: AppPlanBase,
  service: ServicePlan,
  extra: Readonly<Record<string, string>> = {},
): ServiceCreateLabels => {
  const authored = authoredLabels(service);
  const helperSource = containerHelperBindSource(service.mounts);
  const scratchLabels = scratchLabelsForPlan(plan);
  const lando = {
    [APP_LABEL]: plan.id,
    [APP_ROOT_LABEL]: plan.root,
    [SERVICE_LABEL]: service.name,
    ...scratchLabels,
    ...(service.parked === true ? { [PARKED_LABEL]: "true" } : {}),
    // The mount proof accepts a proxy-rewritten bind source only from what Lando recorded here.
    ...(helperSource === undefined ? {} : { [HELPER_SOURCE_LABEL]: helperSource }),
    ...secretLabels(service),
    ...extra,
    ...dataRootLabels(plan.identity?.dataRoot),
    ...(scratchLabels[SCRATCH_ID_LABEL] === undefined ? {} : { [PROVIDER_LABEL]: plan.provider }),
  };
  const planned = containerIntegrationLabels(
    service.environment,
    { ...authored, ...lando },
    service.extensions,
  );
  const integration = containerIntegrationLabels(service.environment, {}, service.extensions);
  return {
    planned,
    user: Object.keys(authored).filter(
      (name) =>
        Object.hasOwn(planned, name) &&
        !Object.hasOwn(lando, name) &&
        !Object.hasOwn(integration, name) &&
        name !== CREATE_CONFIG_LABEL,
    ),
  };
};
