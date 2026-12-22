import { Cause, DateTime, Effect, Exit, Result, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import {
  type DatabaseConnection,
  type EnvironmentValue,
  LandofileShape,
  LogSource,
  type ProviderId,
  ServiceConfig,
  ServiceName,
  ServicePlan,
  landoServiceStoreName,
} from "../schema/index.ts";
import type {
  ServiceAppMountIntent,
  ServiceBuildStepIntent,
  ServiceFeatureContext,
  ServiceFeatureDefinition,
  ServiceMountIntent,
  ServiceType,
  ServiceTypeInput,
  ServiceTypeResolution,
} from "../services/index.ts";
import { ContractFailure, isNonEmptyString, providerCapabilityReads } from "./_shared.ts";
import { serviceEndpointDeclarations } from "./endpoint-declaration-contract.ts";

export * from "./app-feature-contract.ts";

export const TestServiceType: ServiceType = {
  id: "test",
  name: "test",
  base: "lando",
  schema: Schema.Unknown,
  resolve: (input: ServiceTypeInput) =>
    Effect.succeed({
      base: "lando",
      normalizedConfig: input.service,
      features: [],
    } satisfies ServiceTypeResolution),
};

const serviceCompositionFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `ServiceType composition contract failed: ${assertion}`,
    assertion,
    details,
  });

const requireServiceComposition = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(serviceCompositionFailure(assertion, details));

/** Input the composition contract feeds into {@link ServiceType.resolve}. */
export interface ServiceCompositionContractInput {
  readonly serviceType: ServiceType;
  /** Landofile service block whose decoded config is resolved. */
  readonly landofileService: Record<string, unknown>;
  readonly serviceName?: string;
  readonly appName?: string;
  readonly appRoot?: string;
  readonly providerId?: ProviderId;
}

/**
 * Run the service-composition contract: the type exposes a non-empty id/name,
 * declares a `base` of `"l337"` or `"lando"`, and `resolve()` is an Effect that
 * yields a `ServiceTypeResolution` with decoded `normalizedConfig` and a stable
 * (replay-equal) `features` array — and never returns a `ServicePlan`.
 */
export const runServiceCompositionContract = Effect.fnUntraced(function* (
  input: ServiceCompositionContractInput,
): Effect.fn.Return<void, ContractFailure> {
  const serviceType = input.serviceType;
  const serviceName = input.serviceName ?? "web";
  const appName = input.appName ?? "myapp";
  const appRoot = input.appRoot ?? `/srv/apps/${appName}`;

  yield* requireServiceComposition(
    isNonEmptyString(serviceType.id),
    "service type exposes a non-empty id",
    serviceType.id,
  );
  yield* requireServiceComposition(
    isNonEmptyString(serviceType.name),
    "service type exposes a non-empty name",
    serviceType.name,
  );
  yield* requireServiceComposition(
    serviceType.base === "l337" || serviceType.base === "lando",
    "service type declares a base of l337 or lando",
    serviceType.base,
  );
  yield* requireServiceComposition(
    typeof serviceType.resolve === "function",
    "service type resolve is callable",
    typeof serviceType.resolve,
  );

  const decodedLandofile = Schema.decodeUnknownResult(LandofileShape)({
    name: appName,
    services: { [serviceName]: input.landofileService },
  });
  yield* requireServiceComposition(
    Result.isSuccess(decodedLandofile),
    "landofile service input decodes through LandofileShape",
    Result.isFailure(decodedLandofile) ? decodedLandofile.failure : undefined,
  );
  if (Result.isFailure(decodedLandofile)) return;

  const decodedService = decodedLandofile.success.services?.[ServiceName.make(serviceName)];
  yield* requireServiceComposition(
    decodedService !== undefined,
    "landofile decode preserves the requested service entry",
    { serviceName },
  );
  if (decodedService === undefined) return;

  const makeInput = (): ServiceTypeInput => ({
    name: serviceName,
    service: decodedService,
    appRoot,
    appName,
    ...(input.providerId === undefined ? {} : { provider: input.providerId }),
    metadata: {
      resolvedAt: DateTime.formatIso(DateTime.makeUnsafe("2026-05-10T18:51:00Z")),
      source: "@lando/sdk/test/service-composition-contract",
      runtime: 4,
    },
    host: {
      os: "linux",
      user: "test",
      uid: "1000",
      gid: "1000",
      home: "/home/test",
      arch: "x64",
    },
  });

  const resolution = yield* serviceType
    .resolve(makeInput())
    .pipe(mapFailures((cause) => serviceCompositionFailure("service type resolve succeeds", String(cause))));

  yield* requireServiceComposition(
    typeof resolution === "object" && resolution !== null,
    "resolve returns a ServiceTypeResolution object",
    resolution,
  );
  yield* requireServiceComposition(
    !Schema.is(ServicePlan)(resolution as unknown),
    "resolve returns a resolution, not a hand-built ServicePlan",
    { keys: Object.keys(resolution as unknown as Record<string, unknown>) },
  );
  yield* requireServiceComposition(
    resolution.base === serviceType.base,
    "resolution base matches the declared service type base",
    { declared: serviceType.base, resolved: resolution.base },
  );

  const normalizedDecodes = Schema.is(ServiceConfig)(resolution.normalizedConfig);
  yield* requireServiceComposition(
    normalizedDecodes,
    "resolution normalizedConfig is a valid ServiceConfig",
    resolution.normalizedConfig,
  );

  yield* requireServiceComposition(
    Array.isArray(resolution.features),
    "resolution features is an array of FeatureRefs",
    resolution.features,
  );
  for (const [index, feature] of resolution.features.entries()) {
    yield* requireServiceComposition(
      isNonEmptyString(feature.id),
      "resolution feature declares a non-empty id",
      { index, feature },
    );
  }

  const logSources = resolution.logSources ?? [];
  yield* requireServiceComposition(
    Array.isArray(logSources),
    "resolution logSources is an array of LogSources",
    resolution.logSources,
  );
  const sourceIds = new Set<string>();
  for (const [index, source] of logSources.entries()) {
    yield* requireServiceComposition(
      Schema.is(LogSource)(source),
      "resolution logSource is a valid LogSource",
      { index, source },
    );
    yield* requireServiceComposition(
      !sourceIds.has(String(source.id)),
      "resolution logSource ids are unique within the service",
      { index, source },
    );
    sourceIds.add(String(source.id));
    yield* requireServiceComposition(
      source.path === undefined || source.path.startsWith("/"),
      "resolution logSource path is absolute",
      {
        index,
        source,
      },
    );
    yield* requireServiceComposition(
      resolution.base === "lando" || source.strategy !== "redirect",
      "resolution logSource strategy is supported by the base",
      { base: resolution.base, index, source },
    );
  }

  const second = yield* serviceType
    .resolve(makeInput())
    .pipe(
      mapFailures((cause) => serviceCompositionFailure("service type resolve is replay-safe", String(cause))),
    );
  yield* requireServiceComposition(
    second.base === resolution.base &&
      stableJson(second.normalizedConfig) === stableJson(resolution.normalizedConfig),
    "resolution base + normalizedConfig stable across replays",
    {
      first: { base: resolution.base, normalizedConfig: resolution.normalizedConfig },
      second: { base: second.base, normalizedConfig: second.normalizedConfig },
    },
  );
  yield* requireServiceComposition(
    second.features.length === resolution.features.length &&
      second.features.every((feature, index) => feature.id === resolution.features[index]?.id),
    "resolution feature list is stable across replays",
    { first: resolution.features, second: second.features },
  );
  yield* requireServiceComposition(
    stableJson(second.logSources ?? []) === stableJson(logSources),
    "resolution logSources are stable across replays",
    { first: logSources, second: second.logSources ?? [] },
  );
});

const serviceFeatureFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `ServiceFeature contract failed: ${assertion}`,
    assertion,
    details,
  });

const requireServiceFeature = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(serviceFeatureFailure(assertion, details));

const hasRealizationDecision = (intent: unknown): boolean =>
  typeof intent === "object" && intent !== null && "realization" in intent;

const stableUnknown = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableUnknown);
  if (value instanceof Map) {
    return Array.from(value.entries())
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
      .map(([key, entry]) => [key, stableUnknown(entry)]);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableUnknown(entry)]),
    );
  }
  return value;
};

const stableJson = (value: unknown): string => JSON.stringify(stableUnknown(value));

const recordingServiceFeatureDraft = (
  recorded: ReturnType<typeof makeRecordingServiceFeatureContext>["recorded"],
) => ({
  env: Array.from(recorded.env.entries()).sort(([left], [right]) => left.localeCompare(right)),
  routeHostnameEnv: [...recorded.routeHostnameEnv],
  mounts: stableUnknown(recorded.mounts),
  appMounts: stableUnknown(recorded.appMounts),
  buildSteps: stableUnknown(recorded.buildSteps),
  extensions: Array.from(recorded.extensions.entries()).sort(([left], [right]) => left.localeCompare(right)),
  storage: stableUnknown(recorded.storage),
  dependencyEnvironments: stableUnknown(recorded.dependencyEnvironments),
  endpoints: stableUnknown(recorded.endpoints),
  dependencies: stableUnknown(recorded.dependencies),
  hostAliases: stableUnknown(recorded.hostAliases),
  settings: stableUnknown(recorded.settings),
});

/** Input the feature contract uses to execute a single service feature. */
export interface ServiceFeatureContractHarness {
  readonly feature: ServiceFeatureDefinition;
  readonly serviceName?: string;
  readonly serviceType?: string;
  readonly base?: "l337" | "lando";
  readonly primary?: boolean;
  readonly appName?: string;
  readonly appSlug?: string;
  readonly appRoot?: string;
  readonly normalizedConfig?: ServiceConfig;
  readonly connection?: DatabaseConnection;
  readonly config?: Readonly<Record<string, unknown>>;
}

const makeRecordingServiceFeatureContext = (input: ServiceFeatureContractHarness) => {
  const recorded = {
    env: new Map<string, EnvironmentValue>(),
    routeHostnameEnv: [] as string[],
    mounts: [] as ServiceMountIntent[],
    appMounts: [] as ServiceAppMountIntent[],
    buildSteps: [] as ServiceBuildStepIntent[],
    extensions: new Map<string, unknown>(),
    storage: [] as unknown[],
    dependencyEnvironments: [] as unknown[],
    endpoints: [] as unknown[],
    dependencies: [] as unknown[],
    hostAliases: [] as unknown[],
    settings: {} as Record<string, unknown>,
    forbiddenReads: new Set<string>(),
  };

  const context: ServiceFeatureContext = {
    serviceName: input.serviceName ?? "web",
    serviceType: input.serviceType ?? "test",
    base: input.base ?? "lando",
    primary: input.primary ?? false,
    ...(input.appName === undefined ? {} : { appName: input.appName }),
    appRoot: input.appRoot ?? "/srv/apps/myapp",
    normalizedConfig: input.normalizedConfig ?? { type: "test" },
    authoredMounts: [],
    ...(input.connection === undefined ? {} : { connection: input.connection }),
    config: input.config ?? {},
    serviceStoreName: (role) =>
      landoServiceStoreName(input.appSlug ?? "myapp", input.serviceName ?? "web", role),
    addEnv(name, value) {
      recorded.env.set(name, value);
    },
    defaultEnvFromPrimaryRouteHostname(name) {
      recorded.routeHostnameEnv.push(name);
    },
    addMount(mount) {
      recorded.mounts.push(mount);
    },
    setAppMount(mount) {
      recorded.appMounts.push(mount);
    },
    addBuildStep(step) {
      recorded.buildSteps.push(step);
    },
    addExtension(key, value) {
      recorded.extensions.set(key, value);
    },
    addStorage(storage) {
      recorded.storage.push(storage);
    },
    addDependencyEnvironment(intent) {
      recorded.dependencyEnvironments.push(intent);
    },
    addDependency(dependency) {
      recorded.dependencies.push(dependency);
    },
    addHostAlias(alias) {
      recorded.hostAliases.push(alias);
    },
    setHealthcheck(healthcheck) {
      recorded.settings.healthcheck = healthcheck;
    },
    setReadiness(readiness) {
      recorded.settings.readiness = readiness;
    },
    setListenerAuthority(authority) {
      recorded.settings.listenerAuthority = authority;
    },
    setDataVersion(contract) {
      recorded.settings.dataVersion = contract;
    },
    setCerts(certs) {
      recorded.settings.certs = certs;
    },
    setEntrypoint(entrypoint) {
      recorded.settings.entrypoint = entrypoint;
    },
    setCommand(command) {
      recorded.settings.command = command;
    },
    setInit(init) {
      recorded.settings.init = init;
    },
    setArtifact(artifact) {
      recorded.settings.artifact = artifact;
    },
    setUser(user) {
      recorded.settings.user = user;
    },
    setWorkingDirectory(path) {
      recorded.settings.workingDirectory = path;
    },
    setDocumentRoot(path) {
      recorded.settings.documentRoot = path;
    },
  };

  const proxiedContext = new Proxy(context, {
    get(target, property, receiver) {
      if (typeof property === "string" && providerCapabilityReads.has(property)) {
        recorded.forbiddenReads.add(property);
      }
      return Reflect.get(target, property, receiver);
    },
    has(target, property) {
      if (typeof property === "string" && providerCapabilityReads.has(property)) {
        recorded.forbiddenReads.add(property);
      }
      return Reflect.has(target, property);
    },
  });

  return { context: proxiedContext, recorded };
};

/**
 * Run the service-feature contract: a feature exposes a stable id/priority/apply
 * hook, its `apply` succeeds against the published provider-neutral context, it
 * does not inspect provider capabilities, and its emitted mount/app-mount intent
 * never includes a realization decision.
 */
export const runServiceFeatureContract = Effect.fnUntraced(function* (
  input: ServiceFeatureContractHarness,
): Effect.fn.Return<void, ContractFailure> {
  const feature = input.feature;

  yield* requireServiceFeature(
    isNonEmptyString(feature.id),
    "service feature exposes a non-empty id",
    feature.id,
  );
  yield* requireServiceFeature(
    Number.isFinite(feature.priority),
    "service feature exposes a finite priority",
    feature.priority,
  );
  yield* requireServiceFeature(
    typeof feature.apply === "function",
    "service feature apply is callable",
    typeof feature.apply,
  );
  yield* requireServiceFeature(
    feature.requires === undefined ||
      (Array.isArray(feature.requires) && feature.requires.every(isNonEmptyString)),
    "service feature requires is an array of non-empty capability strings",
    feature.requires,
  );

  const { context, recorded } = makeRecordingServiceFeatureContext(input);
  recorded.endpoints.push(...(yield* serviceEndpointDeclarations(feature, context)));
  const applyEffect = yield* Effect.try({
    try: () => feature.apply(context),
    catch: (cause) => serviceFeatureFailure("feature apply succeeds", String(cause)),
  });
  const applyExit = yield* Effect.exit(applyEffect);
  if (Exit.isFailure(applyExit)) {
    yield* Effect.fail(serviceFeatureFailure("feature apply succeeds", Cause.pretty(applyExit.cause)));
    return;
  }

  yield* requireServiceFeature(
    recorded.forbiddenReads.size === 0,
    "feature does not inspect provider capabilities",
    Array.from(recorded.forbiddenReads),
  );

  const mountWithRealization = recorded.mounts.find(hasRealizationDecision);
  yield* requireServiceFeature(
    mountWithRealization === undefined,
    "feature emits mount intent without realization decisions",
    mountWithRealization,
  );

  const appMountWithRealization = recorded.appMounts.find(hasRealizationDecision);
  yield* requireServiceFeature(
    appMountWithRealization === undefined,
    "feature emits app mount intent without realization decisions",
    appMountWithRealization,
  );

  const storageWithRealization = recorded.storage.find(hasRealizationDecision);
  yield* requireServiceFeature(
    storageWithRealization === undefined,
    "feature emits storage intent without realization decisions",
    storageWithRealization,
  );

  const endpointWithRealization = recorded.endpoints.find(hasRealizationDecision);
  yield* requireServiceFeature(
    endpointWithRealization === undefined,
    "feature emits endpoint intent without realization decisions",
    endpointWithRealization,
  );

  const second = makeRecordingServiceFeatureContext(input);
  second.recorded.endpoints.push(...(yield* serviceEndpointDeclarations(feature, second.context)));
  const secondApplyEffect = yield* Effect.try({
    try: () => feature.apply(second.context),
    catch: (cause) => serviceFeatureFailure("feature apply succeeds", String(cause)),
  });
  const secondApplyExit = yield* Effect.exit(secondApplyEffect);
  if (Exit.isFailure(secondApplyExit)) {
    yield* Effect.fail(serviceFeatureFailure("feature apply succeeds", Cause.pretty(secondApplyExit.cause)));
    return;
  }

  const firstDraft = recordingServiceFeatureDraft(recorded);
  const secondDraft = recordingServiceFeatureDraft(second.recorded);
  yield* requireServiceFeature(
    stableJson(firstDraft) === stableJson(secondDraft),
    "service feature apply is deterministic/idempotent",
    { first: firstDraft, second: secondDraft },
  );
});
