import { L337_BASE_DEFAULT_FEATURE_IDS } from "@lando/engine/services/base/l337";
import { LANDO_BASE_DEFAULT_FEATURE_IDS } from "@lando/engine/services/base/lando";
import { type ComposeServiceFeature, composeService } from "@lando/engine/services/feature";
import { applyAuthoredHealthcheck, validateAuthoredAppMount } from "@lando/engine/services/planner";
import {
  type PlanMetadata,
  ProviderId,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceFeatureDefinition, ServiceType, ServiceTypeHostFacts } from "@lando/sdk/services";
import { Effect } from "effect";

export interface ComposeServicePlanArgs {
  readonly serviceType: ServiceType;
  readonly service: ServiceConfig;
  readonly appRoot: string;
  readonly appName?: string;
  readonly provider?: ProviderId;
  readonly serviceName?: string;
  readonly metadata: typeof PlanMetadata.Encoded;
  readonly host?: ServiceTypeHostFacts;
  readonly featureDefinitions: ReadonlyMap<string, ServiceFeatureDefinition>;
}

const baseDefaultFeatureIds = (base: "l337" | "lando"): ReadonlyArray<string> =>
  base === "lando" ? LANDO_BASE_DEFAULT_FEATURE_IDS : L337_BASE_DEFAULT_FEATURE_IDS;

const featureDefinitionFor = (
  id: string,
  featureDefinitions: ReadonlyMap<string, ServiceFeatureDefinition>,
): ServiceFeatureDefinition => {
  const definition = featureDefinitions.get(id);
  if (definition === undefined)
    throw new Error(`Service feature "${id}" is not registered in the test harness.`);
  return definition;
};

const composeFeatureFor = (
  featureRef: { readonly id: string; readonly config?: Record<string, unknown> },
  featureDefinitions: ReadonlyMap<string, ServiceFeatureDefinition>,
): ComposeServiceFeature => ({
  id: featureRef.id,
  ...(featureRef.config === undefined ? {} : { config: featureRef.config }),
  definition: featureDefinitionFor(featureRef.id, featureDefinitions),
});

const complete = (plan: Effect.Success<ReturnType<typeof composeService>>): ServicePlan =>
  ({
    ...plan,
    processUser:
      plan.user !== undefined && plan.user.length > 0
        ? { source: "user", user: plan.user }
        : { source: "image" },
  }) as ServicePlan;

export const composeServicePlan = async (args: ComposeServicePlanArgs): Promise<ServicePlan> => {
  const serviceName = args.serviceName ?? "web";
  const provider = args.provider ?? ProviderId.make("lando");
  const resolution = await Effect.runPromise(
    args.serviceType.resolve({
      name: serviceName,
      service: args.service,
      appRoot: args.appRoot,
      metadata: args.metadata,
      ...(args.appName === undefined ? {} : { appName: args.appName }),
      ...(args.host === undefined ? {} : { host: args.host }),
    }),
  );

  const resolutionFeatureIds = new Set(resolution.features.map((feature) => feature.id));
  const baseDefaultIds = baseDefaultFeatureIds(resolution.base).filter((id) => !resolutionFeatureIds.has(id));
  const defaultFeatures = baseDefaultIds.map((id) => featureDefinitionFor(id, args.featureDefinitions));
  const features = resolution.features.map((featureRef) =>
    composeFeatureFor(featureRef, args.featureDefinitions),
  );
  const rawPlan = await Effect.runPromise(
    composeService({
      base: {
        name: ServiceName.make(serviceName),
        type: resolution.normalizedConfig.type ?? args.serviceType.id,
        provider,
        primary: serviceName === "web",
        ...(resolution.normalizedConfig.environment === undefined
          ? {}
          : { environment: resolution.normalizedConfig.environment }),
        defaultFeatures,
      },
      baseKind: resolution.base,
      appName: args.appName,
      appSlug: args.appName ?? "myapp",
      appRoot: args.appRoot,
      normalizedConfig: resolution.normalizedConfig,
      features,
      host: args.host,
    }),
  );

  const appMountError = validateAuthoredAppMount(args.service, args.appRoot, serviceName);
  if (appMountError !== undefined) throw appMountError;
  return complete(applyAuthoredHealthcheck(rawPlan, args.service));
};
