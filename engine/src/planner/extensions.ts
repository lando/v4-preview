import type { BuildScript, BuildScriptStep, ServiceConfig, ServicePlan } from "@lando/sdk/schema";
import { serviceAppMount } from "@lando/sdk/schema";
import type { ServiceBuildStepIntent, ServiceMountIntent, ServiceTypeResolution } from "@lando/sdk/services";
import { Predicate } from "effect";

import type { AppFeatureServiceDraft } from "../services/app-feature.ts";
import type { DraftServicePlan, StorageOwnership } from "../services/draft.ts";
import { pickDraftOptionalServicePlanFields, sortRecord } from "../services/draft.ts";

export const SERVICE_FEATURES_EXTENSION_KEY = "@lando/core/service-features";
export const LOG_SOURCES_EXTENSION_KEY = "@lando/core/log-sources";

type NormalizedBuildStep = Exclude<BuildScriptStep, string>;

const normalizeBuildStep = (step: BuildScriptStep): NormalizedBuildStep =>
  typeof step === "string" ? { run: step } : step;

export const normalizeBuildScripts = (value: BuildScript | undefined): ReadonlyArray<NormalizedBuildStep> => {
  if (value === undefined) return [];
  if (typeof value === "string") return [{ run: value }];
  if ("run" in value) return [value];
  return value.map(normalizeBuildStep);
};

export const mergeComposeExtension = <S extends Pick<ServicePlan, "extensions">>(
  servicePlan: S,
  service: ServiceConfig,
): S => {
  // Native start_interval comes only from healthcheck (not readiness): Compose
  // start_interval stays lossless; Lando startIntervalSeconds becomes "<n>s".
  const healthcheck = service.healthcheck === false ? undefined : service.healthcheck;
  const startInterval =
    healthcheck === undefined
      ? undefined
      : healthcheck.start_interval !== undefined
        ? healthcheck.start_interval
        : healthcheck.startIntervalSeconds === undefined
          ? undefined
          : `${healthcheck.startIntervalSeconds}s`;
  const hasDependencyRestart =
    service.depends_on?.some((dependency) => dependency.restart !== undefined) ?? false;
  const authoredExtensions = Object.entries(service).filter(([key]) => key.startsWith("x-"));
  if (
    service.labels === undefined &&
    startInterval === undefined &&
    !hasDependencyRestart &&
    service.configs === undefined &&
    service.secrets === undefined &&
    service.profiles === undefined &&
    authoredExtensions.length === 0
  )
    return servicePlan;

  const composeExtension = servicePlan.extensions.compose;
  const compose = Predicate.isObject(composeExtension) ? { ...composeExtension } : {};
  if (service.labels !== undefined) {
    compose.labels = { ...(Predicate.isObject(compose.labels) ? compose.labels : {}), ...service.labels };
  }
  if (startInterval !== undefined) {
    compose.healthcheck = {
      ...(Predicate.isObject(compose.healthcheck) ? compose.healthcheck : {}),
      start_interval: startInterval,
    };
  }
  if (hasDependencyRestart) {
    const dependsOn = Predicate.isObject(compose.depends_on) ? { ...compose.depends_on } : {};
    for (const dependency of service.depends_on ?? []) {
      if (dependency.restart === undefined) continue;
      const existing = dependsOn[dependency.service];
      dependsOn[dependency.service] = {
        ...(Predicate.isObject(existing) ? existing : {}),
        restart: dependency.restart,
      };
    }
    compose.depends_on = dependsOn;
  }
  if (service.configs !== undefined) compose.configs = service.configs;
  if (service.secrets !== undefined) compose.secrets = service.secrets;
  if (service.profiles !== undefined) compose.profiles = service.profiles;
  for (const [key, value] of authoredExtensions) compose[key] = value;

  return {
    ...servicePlan,
    extensions: { ...servicePlan.extensions, compose },
  };
};

export const serviceFeatureExtension = (
  extensions: ServicePlan["extensions"],
): Record<string, unknown> | undefined => {
  const extension = extensions[SERVICE_FEATURES_EXTENSION_KEY];
  return Predicate.isObject(extension) ? extension : undefined;
};

export const serviceFeatureBuildSteps = (extensions: ServicePlan["extensions"]): ServiceBuildStepIntent[] => {
  const buildSteps = serviceFeatureExtension(extensions)?.buildSteps;
  return Array.isArray(buildSteps) ? buildSteps.map((step) => ({ ...(step as ServiceBuildStepIntent) })) : [];
};

/** Ownership a service declared for its mounted data trees, across passes. */
const serviceFeatureDataTrees = (extensions: ServicePlan["extensions"]): Array<StorageOwnership> => {
  const trees = serviceFeatureExtension(extensions)?.dataTrees;
  return Array.isArray(trees)
    ? trees.map((tree) => {
        const entry = tree as StorageOwnership;
        return entry.owner === "each-writer"
          ? { target: entry.target, owner: "each-writer" }
          : { target: entry.target, owner: "planned-user", seededOwners: [...entry.seededOwners] };
      })
    : [];
};

export const toAppFeatureDraft = ({
  name,
  servicePlan,
  serviceResolution,
  featureIds,
  primary,
}: {
  readonly name: string;
  readonly servicePlan: ServicePlan;
  readonly serviceResolution: ServiceTypeResolution;
  readonly featureIds: ReadonlyArray<string>;
  readonly primary: boolean;
}): AppFeatureServiceDraft => {
  const appMount = serviceAppMount(servicePlan);
  return {
    name: servicePlan.name,
    serviceName: name,
    type: servicePlan.type,
    serviceType: servicePlan.type,
    provider: servicePlan.provider,
    primary,
    base: serviceResolution.base,
    framework: serviceResolution.normalizedConfig.framework,
    featureIds,
    normalizedConfig: serviceResolution.normalizedConfig,
    resolutionMetadata: serviceResolution.metadata,
    ...pickDraftOptionalServicePlanFields(servicePlan),
    environment: { ...servicePlan.environment },
    ...(servicePlan.connection === undefined ? {} : { connection: servicePlan.connection }),
    ...(servicePlan.nonSqlCreds === undefined ? {} : { nonSqlCreds: servicePlan.nonSqlCreds }),
    ...(servicePlan.sqlite === undefined ? {} : { sqlite: servicePlan.sqlite }),
    ...(appMount === undefined
      ? {}
      : {
          appMount: {
            source: appMount.source,
            target: appMount.target,
            readOnly: appMount.readOnly,
            excludes: appMount.excludes ?? [],
            includes: appMount.includes ?? [],
          },
        }),
    mounts: servicePlan.mounts.flatMap((mount): ServiceMountIntent[] => {
      switch (mount.type) {
        case "bind": {
          const { realization: _realization, role, mountKey: _mountKey, ...intent } = mount;
          return role === "app" ? [] : [intent];
        }
        case "tmpfs":
          return [mount];
        case "volume":
          return [];
        default: {
          const exhaustive: never = mount;
          return exhaustive;
        }
      }
    }),
    buildSteps: serviceFeatureBuildSteps(servicePlan.extensions),
    storage: servicePlan.mounts
      .filter((mount) => mount.type === "volume")
      .map((mount) => ({
        store: mount.store,
        target: mount.target,
        readOnly: mount.readOnly,
        ...(mount.subpath === undefined ? {} : { subpath: mount.subpath }),
      })),
    storageOwnership: serviceFeatureDataTrees(servicePlan.extensions),
    endpoints: servicePlan.endpoints.map((endpoint) => ({ ...endpoint })),
    dependsOn: servicePlan.dependsOn.map((dependency) => ({ ...dependency })),
    hostAliases: servicePlan.hostAliases.map((alias) => ({ ...alias })),
    ...(serviceResolution.metadata === undefined ? {} : { provenance: serviceResolution.metadata }),
  };
};

export const servicePlanFromDraft = (
  draft: DraftServicePlan,
  routes: ServicePlan["routes"],
  metadata: ServicePlan["metadata"],
  extensions: ServicePlan["extensions"],
): ServicePlan => ({
  name: draft.name,
  type: draft.type,
  provider: draft.provider,
  ...pickDraftOptionalServicePlanFields(draft),
  environment: sortRecord(draft.environment),
  ...(draft.sqlite !== undefined
    ? { sqlite: draft.sqlite }
    : draft.connection !== undefined
      ? { connection: draft.connection }
      : draft.nonSqlCreds === undefined
        ? {}
        : { nonSqlCreds: draft.nonSqlCreds }),
  mounts: [
    ...(draft.appMount === undefined
      ? []
      : [
          {
            ...draft.appMount,
            type: "bind" as const,
            origin: "service" as const,
            relativeTo: "app" as const,
            role: "app" as const,
            realization: "passthrough" as const,
          },
        ]),
    ...draft.mounts.map((mount) =>
      mount.type === "bind"
        ? { ...mount, origin: "service" as const, realization: "passthrough" as const }
        : { ...mount, origin: "service" as const },
    ),
    ...draft.storage.map((storage) => ({ ...storage, origin: "service" as const, type: "volume" as const })),
  ],
  endpoints: draft.endpoints.map((endpoint) => ({ ...endpoint })),
  routes: routes.map((route) => ({ ...route })),
  dependsOn: draft.dependsOn.map((dependency) => ({ ...dependency })),
  hostAliases: draft.hostAliases.map((alias) => ({ ...alias })),
  metadata,
  extensions: servicePlanExtensionsFromDraft(draft, extensions),
});

const servicePlanExtensionsFromDraft = (
  draft: DraftServicePlan,
  extensions: ServicePlan["extensions"],
): ServicePlan["extensions"] => {
  const featureIds = draft.featureIds ?? [];
  const dataTrees = draft.storageOwnership ?? [];
  if (
    draft.buildSteps.length === 0 &&
    featureIds.length === 0 &&
    dataTrees.length === 0 &&
    serviceFeatureExtension(extensions)?.dataTrees === undefined
  )
    return extensions;
  return {
    ...extensions,
    [SERVICE_FEATURES_EXTENSION_KEY]: {
      ...serviceFeatureExtension(extensions),
      ...(featureIds.length === 0 ? {} : { featureIds: [...featureIds] }),
      dataTrees: dataTrees.map((tree) => ({ ...tree })),
      // An image step inherits the planned process user. A userless app step
      // keeps no user so it runs as the command identity: the applied project
      // user, else the container default, which is that same process user.
      buildSteps: draft.buildSteps.map(({ user: authoredUser, ...step }) => {
        const user = authoredUser ?? (step.phase === "app" ? undefined : draft.user);
        return { ...step, ...(user === undefined ? {} : { user }) };
      }),
    },
  };
};
