import { compileAuthoredMounts } from "@lando/engine/planner/authored-mounts";
import { prepareServiceMounts } from "@lando/engine/planner/mounts";
import { normalizeAppSlug } from "@lando/engine/planner/naming";
import { L337_BASE_DEFAULT_FEATURE_IDS } from "@lando/engine/services/base/l337";
import { LANDO_BASE_DEFAULT_FEATURE_IDS } from "@lando/engine/services/base/lando";
import { type ComposeServiceFeature, composeService } from "@lando/engine/services/feature";
import { applyAuthoredHealthcheck, validateAuthoredAppMount } from "@lando/engine/services/planner";
import {
  type AppPlan,
  type PlanMetadata,
  ProviderId,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
  orderMounts,
} from "@lando/sdk/schema";
import type {
  ServiceFeatureDefinition,
  ServiceType,
  ServiceTypeHostFacts,
  ServiceTypeProjectFileInput,
} from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { appNameFor } from "../../src/app-name.ts";
import { serviceFeatures } from "../../src/features/index.ts";
import { assertConnectionProjections } from "../../src/services/_connection-helpers.ts";

export interface ComposeServicePlanArgs {
  readonly serviceType: ServiceType;
  readonly service: ServiceConfig;
  readonly appRoot: string;
  readonly appName?: string;
  readonly dataName?: string;
  readonly provider?: ProviderId;
  readonly serviceName?: string;
  readonly metadata: typeof PlanMetadata.Encoded;
  readonly host?: ServiceTypeHostFacts;
  readonly applyAuthoredWrappers?: boolean;
  readonly featureOverrides?: ReadonlyMap<string, ServiceFeatureDefinition>;
  readonly projectFiles?: ReadonlyArray<ServiceTypeProjectFileInput>;
}

const baseDefaultFeatureIds = (base: "l337" | "lando"): ReadonlyArray<string> =>
  base === "lando" ? LANDO_BASE_DEFAULT_FEATURE_IDS : L337_BASE_DEFAULT_FEATURE_IDS;

const featureDefinitionFor = (
  id: string,
  featureOverrides: ReadonlyMap<string, ServiceFeatureDefinition> | undefined,
): ServiceFeatureDefinition => {
  const definition = featureOverrides?.get(id) ?? serviceFeatures.get(id);
  if (definition === undefined)
    throw new Error(`Service feature "${id}" is not registered in the test harness.`);
  return definition;
};

const composeFeatureFor = (
  featureRef: { readonly id: string; readonly config?: Record<string, unknown> },
  featureOverrides: ReadonlyMap<string, ServiceFeatureDefinition> | undefined,
): ComposeServiceFeature => ({
  id: featureRef.id,
  ...(featureRef.config === undefined ? {} : { config: featureRef.config }),
  definition: featureDefinitionFor(featureRef.id, featureOverrides),
});

/**
 * The named volumes a service asks for have to appear on the app plan as well. Without them the
 * engine creates each volume unlabeled, so no teardown can find it and every run leaks its data.
 */
export const serviceVolumeStores = (service: ServicePlan): AppPlan["stores"] =>
  service.mounts
    .filter((mount) => mount.type === "volume")
    .map((mount) => ({ name: mount.store, scope: "app" as const, kind: "data" as const }));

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
      ...(args.dataName === undefined ? {} : { dataName: args.dataName }),
      ...(args.host === undefined ? {} : { host: args.host }),
      ...(args.projectFiles === undefined ? {} : { projectFiles: args.projectFiles }),
    }),
  );

  const resolutionFeatureIds = new Set(resolution.features.map((feature) => feature.id));
  const baseDefaultIds = baseDefaultFeatureIds(resolution.base).filter((id) => !resolutionFeatureIds.has(id));
  const defaultFeatures = baseDefaultIds.map((id) => featureDefinitionFor(id, args.featureOverrides));
  const features = resolution.features.map((featureRef) =>
    composeFeatureFor(featureRef, args.featureOverrides),
  );

  const mountContext = {
    appRoot: args.appRoot,
    appSlug: args.appName ?? "myapp",
    serviceName,
  };
  const authoredMounts =
    args.applyAuthoredWrappers === false
      ? undefined
      : compileAuthoredMounts(mountContext, resolution.normalizedConfig, args.service.storage);
  if (authoredMounts instanceof Error) throw authoredMounts;

  const rawPlan = await Effect.runPromise(
    composeService({
      base: {
        name: ServiceName.make(serviceName),
        type: resolution.normalizedConfig.type ?? args.serviceType.id,
        serviceTypeId: args.serviceType.id,
        provider,
        primary: serviceName === "web",
        ...(resolution.connection === undefined ? {} : { connection: resolution.connection }),
        ...(resolution.nonSqlCreds === undefined ? {} : { nonSqlCreds: resolution.nonSqlCreds }),
        ...(resolution.normalizedConfig.environment === undefined
          ? {}
          : { environment: resolution.normalizedConfig.environment }),
        defaultFeatures,
      },
      baseKind: resolution.base,
      appName: args.appName,
      ...(args.dataName === undefined ? {} : { dataName: args.dataName }),
      appSlug: normalizeAppSlug(appNameFor(args), args.appRoot),
      appRoot: args.appRoot,
      ...(authoredMounts === undefined ? {} : { authoredMounts: authoredMounts.mounts }),
      normalizedConfig: resolution.normalizedConfig,
      resolutionMetadata: resolution.metadata,
      features,
      host: args.host,
    }),
  );

  if (resolution.connection !== undefined)
    assertConnectionProjections(resolution.connection, rawPlan.environment);
  if (args.applyAuthoredWrappers === false) return makeServicePlanFixture(rawPlan);
  const appMountError = validateAuthoredAppMount(args.service, args.appRoot, serviceName);
  if (appMountError !== undefined) throw appMountError;
  const planned = prepareServiceMounts({
    context: mountContext,
    servicePlan: rawPlan,
    normalizedConfig: resolution.normalizedConfig,
    storage: args.service.storage,
  });
  if (planned instanceof Error) throw planned;
  return makeServicePlanFixture(
    applyAuthoredHealthcheck(
      { ...planned.servicePlan, mounts: orderMounts(planned.servicePlan.mounts) },
      args.service,
    ),
  );
};
