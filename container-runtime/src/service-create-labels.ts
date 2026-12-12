import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import { containerHelperBindSource } from "./container-helper.ts";
import { CREATE_CONFIG_LABEL } from "./create-fingerprint.ts";
import { dataRootLabels } from "./data-root-labels.ts";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  HELPER_SOURCE_LABEL,
  PARKED_LABEL,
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

const authoredLabels = (service: ServicePlan): Record<string, string> => {
  const compose = service.extensions.compose;
  const labels =
    typeof compose === "object" && compose !== null && !Array.isArray(compose) && "labels" in compose
      ? compose.labels
      : undefined;
  // Only Lando marks a container parked or records its helper bind source; an authored marker
  // would misreport an ordinary container or vouch for a helper mount Lando never requested.
  return typeof labels === "object" && labels !== null && !Array.isArray(labels)
    ? Object.fromEntries(
        Object.entries(labels).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && entry[0] !== PARKED_LABEL && entry[0] !== HELPER_SOURCE_LABEL,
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
  const lando = {
    [APP_LABEL]: plan.id,
    [APP_ROOT_LABEL]: plan.root,
    [SERVICE_LABEL]: service.name,
    ...scratchLabelsForPlan(plan),
    ...(service.parked === true ? { [PARKED_LABEL]: "true" } : {}),
    // The mount proof accepts a proxy-rewritten bind source only from what Lando recorded here.
    ...(helperSource === undefined ? {} : { [HELPER_SOURCE_LABEL]: helperSource }),
    ...extra,
    ...dataRootLabels(plan.identity?.dataRoot),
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
