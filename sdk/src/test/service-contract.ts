import { Cause, DateTime, Effect, Exit, Result, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { canonicalJson } from "../digest/index.ts";

import {
  type DatabaseConnection,
  type Environment,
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
  AppFeatureContext,
  AppFeatureDefinition,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
  ClonedServiceRequest,
  ServiceAppMountIntent,
  ServiceBuildStepIntent,
  ServiceFeatureContext,
  ServiceFeatureDefinition,
  ServiceMountIntent,
  ServiceType,
  ServiceTypeInput,
  ServiceTypeResolution,
} from "../services/index.ts";
import { ContractFailure, isNonEmptyString } from "./_shared.ts";
import { appEndpointDeclarations, serviceEndpointDeclarations } from "./endpoint-declaration-contract.ts";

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

const providerCapabilityReads = new Set(["capabilities", "provider", "providerId"]);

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

const appFeatureFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `AppFeature contract failed: ${assertion}`,
    assertion,
    details,
  });

const requireAppFeature = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(appFeatureFailure(assertion, details));

/** A resolved service draft the app-feature contract evaluates selectors against. */
export interface AppFeatureContractService {
  readonly serviceName: string;
  readonly serviceType: string;
  readonly base?: "l337" | "lando";
  readonly framework?: string;
  readonly primary?: boolean;
  readonly featureIds?: ReadonlyArray<string>;
  readonly environment?: Environment;
  /** Extra resolved-config fields a feature may read, merged over `{ type: serviceType }`. */
  readonly normalizedConfig?: ServiceConfig;
  readonly connection?: DatabaseConnection;
}

/**
 * What an app feature does with the seeded services:
 * - `contributes`: activation and selection match, and apply mutates a selected draft, queues a
 *   clone, or the feature declares an endpoint.
 * - `inactive`: activation matches no seeded service, so planning never applies the feature.
 * - `active-no-op`: activation and selection match, but the feature contributes nothing.
 */
export type AppFeatureContractOutcome = "contributes" | "inactive" | "active-no-op";

/** Input the app-feature contract uses to execute a single app feature. */
export interface AppFeatureContractHarness {
  readonly feature: AppFeatureDefinition;
  readonly services: ReadonlyArray<AppFeatureContractService>;
  /** Defaults to `contributes`. */
  readonly outcome?: AppFeatureContractOutcome;
  readonly appName?: string;
  readonly appRoot?: string;
  readonly config?: Readonly<Record<string, unknown>>;
  /** Receives the clone requests `apply` recorded, after the replay assertions pass. */
  readonly onRecordedClones?: (clones: ReadonlyArray<ClonedServiceRequest>) => void;
}

interface RecordedAppFeatureService {
  readonly view: AppFeatureServiceView;
  readonly env: Map<string, EnvironmentValue>;
  mutated: boolean;
}

const matchesActivation = (feature: AppFeatureDefinition, service: AppFeatureContractService): boolean => {
  const match = feature.activatedBy?.services;
  if (match === undefined) return true;
  const typeOk = match.type === undefined || service.serviceType === match.type;
  const featureOk = match.hasFeature === undefined || (service.featureIds ?? []).includes(match.hasFeature);
  return typeOk && featureOk;
};

const matchesSelectors = (feature: AppFeatureDefinition, service: AppFeatureContractService): boolean => {
  const selectors = feature.selectors;
  if (selectors === undefined) return true;
  if (selectors.types?.includes(service.serviceType)) return true;
  if (service.framework !== undefined && selectors.framework?.includes(service.framework)) return true;
  if (selectors.hasFeature?.some((id) => (service.featureIds ?? []).includes(id))) return true;
  if (selectors.names?.includes(service.serviceName)) return true;
  return false;
};

const makeRecordingAppFeatureContext = (
  input: AppFeatureContractHarness,
  options?: { readonly forceNoSelection?: boolean },
) => {
  const selectedNames =
    options?.forceNoSelection === true
      ? []
      : input.services
          .filter((service) => matchesSelectors(input.feature, service))
          .map((service) => service.serviceName);
  const selectedSet = new Set(selectedNames);

  const records = new Map<string, RecordedAppFeatureService>();
  const forbiddenReads = new Set<string>();
  for (const service of input.services) {
    const view: AppFeatureServiceView = {
      serviceName: service.serviceName,
      serviceType: service.serviceType,
      base: service.base ?? "lando",
      framework: service.framework,
      primary: service.primary ?? false,
      featureIds: service.featureIds ?? [],
      normalizedConfig: { type: service.serviceType, ...service.normalizedConfig },
      ...(service.connection === undefined ? {} : { connection: service.connection }),
    };
    records.set(service.serviceName, {
      view,
      env: new Map(Object.entries(service.environment ?? {})),
      mutated: false,
    });
  }

  const ledger = new Map<string, EnvironmentValue>();
  const conflicts: Array<{ readonly service: string; readonly key: string }> = [];
  const clones: Array<ClonedServiceRequest> = [];

  const mutatorsFor = (serviceName: string): AppFeatureServiceMutators => {
    const record = records.get(serviceName);
    const recordMutation = () => {
      if (record !== undefined) record.mutated = true;
    };
    const view = record?.view ?? {
      serviceName,
      serviceType: "unknown",
      base: "lando",
      primary: false,
      featureIds: [],
      normalizedConfig: { type: "unknown" },
    };
    return {
      service: view,
      addEnv: (name, value) => {
        const ledgerKey = `${serviceName}\u0000${name}`;
        const existing = ledger.get(ledgerKey);
        if (existing !== undefined && canonicalJson(existing) !== canonicalJson(value))
          conflicts.push({ service: serviceName, key: name });
        ledger.set(ledgerKey, value);
        record?.env.set(name, value);
        recordMutation();
      },
      addMount: recordMutation,
      setAppMount: recordMutation,
      addBuildStep: recordMutation,
      addStorage: recordMutation,
      addDependency: recordMutation,
      addHostAlias: recordMutation,
      setHealthcheck: recordMutation,
      setReadiness: recordMutation,
      setCerts: recordMutation,
      setEntrypoint: recordMutation,
      setCommand: recordMutation,
      setInit: recordMutation,
      setArtifact: recordMutation,
      setUser: recordMutation,
      setWorkingDirectory: recordMutation,
    };
  };

  const context: AppFeatureContext = {
    featureId: input.feature.id,
    ...(input.appName === undefined ? {} : { appName: input.appName }),
    appRoot: input.appRoot ?? "/srv/apps/myapp",
    config: input.config ?? {},
    selected: selectedNames
      .map((name) => records.get(name)?.view)
      .filter((view): view is AppFeatureServiceView => view !== undefined),
    forEachSelected: (mutate) => {
      for (const name of selectedNames) mutate(mutatorsFor(name));
    },
    select: (name) => (selectedSet.has(name) ? mutatorsFor(name) : undefined),
    addClonedService: (request) => {
      clones.push({
        ...request,
        command: Array.isArray(request.command) ? [...request.command] : request.command,
        ...(request.extraBuildSteps === undefined
          ? {}
          : { extraBuildSteps: request.extraBuildSteps.map((step) => ({ ...step })) }),
        ...(request.extraEnv === undefined ? {} : { extraEnv: { ...request.extraEnv } }),
        ...(request.omitConfigKeys === undefined ? {} : { omitConfigKeys: [...request.omitConfigKeys] }),
      });
    },
  };

  const proxiedContext = new Proxy(context, {
    get(target, property, receiver) {
      if (typeof property === "string" && providerCapabilityReads.has(property)) forbiddenReads.add(property);
      return Reflect.get(target, property, receiver);
    },
  });

  return { context: proxiedContext, records, selectedNames, conflicts, forbiddenReads, clones };
};

/** Selected services in order, with whether apply mutated each and the environment it left. */
const selectedMutations = (run: ReturnType<typeof makeRecordingAppFeatureContext>) =>
  run.selectedNames.map((name) => {
    const record = run.records.get(name);
    return { name, mutated: record?.mutated === true, env: Object.fromEntries(record?.env ?? []) };
  });

/**
 * Run the app-feature contract: a feature exposes a stable id/priority/apply
 * hook; its `apply` selects service drafts through the published selector
 * surface, mutates each selected draft idempotently (a divergent write is a
 * conflict), never inspects provider capabilities, and surfaces its
 * `requires.globalServices` declarations. `outcome` states what the seeded
 * services must make the feature do.
 */
export const runAppFeatureContract = Effect.fnUntraced(function* (
  input: AppFeatureContractHarness,
): Effect.fn.Return<void, ContractFailure> {
  const feature = input.feature;

  yield* requireAppFeature(isNonEmptyString(feature.id), "app feature exposes a non-empty id", feature.id);
  yield* requireAppFeature(
    Number.isFinite(feature.priority),
    "app feature exposes a finite priority",
    feature.priority,
  );
  yield* requireAppFeature(
    typeof feature.apply === "function",
    "app feature apply is callable",
    typeof feature.apply,
  );
  const globalServices = feature.requires?.globalServices ?? [];
  yield* requireAppFeature(
    globalServices.every(isNonEmptyString),
    "app feature requires.globalServices entries are non-empty ids",
    globalServices,
  );

  const outcome = input.outcome ?? "contributes";
  const activatedServices = input.services
    .filter((service) => matchesActivation(feature, service))
    .map((service) => service.serviceName);

  if (outcome === "inactive") {
    yield* requireAppFeature(
      activatedServices.length === 0,
      "app feature activation matches no seeded service",
      { activatedBy: feature.activatedBy, activatedServices },
    );
    const { context, records, selectedNames, forbiddenReads, clones } = makeRecordingAppFeatureContext(
      input,
      { forceNoSelection: true },
    );
    const applyExit = yield* Effect.exit(feature.apply(context));
    if (Exit.isFailure(applyExit)) {
      yield* Effect.fail(appFeatureFailure("app feature apply succeeds", Cause.pretty(applyExit.cause)));
      return;
    }

    const mutatedServices = Array.from(records.entries())
      .filter(([, record]) => record.mutated)
      .map(([serviceName]) => serviceName);
    yield* requireAppFeature(
      selectedNames.length === 0 && mutatedServices.length === 0 && clones.length === 0,
      "app feature with no activation match is a no-op (no mutation, no selected services, no clones)",
      { selectedNames, mutatedServices, clones },
    );
    yield* requireAppFeature(
      forbiddenReads.size === 0,
      "app feature does not inspect provider capabilities",
      Array.from(forbiddenReads),
    );
    return;
  }

  yield* requireAppFeature(
    activatedServices.length > 0,
    "app feature activation matches at least one seeded service",
    { activatedBy: feature.activatedBy },
  );

  const first = makeRecordingAppFeatureContext(input);
  const { context, selectedNames, conflicts, forbiddenReads, clones } = first;
  const declarations = yield* appEndpointDeclarations(feature, context);

  yield* requireAppFeature(
    selectedNames.length > 0,
    "app feature selectors match at least one service draft",
    { selectors: feature.selectors },
  );

  const applyExit = yield* Effect.exit(feature.apply(context));
  if (Exit.isFailure(applyExit)) {
    yield* Effect.fail(appFeatureFailure("app feature apply succeeds", Cause.pretty(applyExit.cause)));
    return;
  }

  yield* requireAppFeature(
    forbiddenReads.size === 0,
    "app feature does not inspect provider capabilities",
    Array.from(forbiddenReads),
  );

  yield* requireAppFeature(
    conflicts.length === 0,
    "app feature mutations are idempotent (no divergent writes)",
    conflicts,
  );

  const selectedForClone = new Set(selectedNames);
  const unselectedClone = clones.find((request) => !selectedForClone.has(request.from));
  yield* requireAppFeature(
    unselectedClone === undefined,
    "app feature clones only selected services",
    unselectedClone,
  );

  const replay = makeRecordingAppFeatureContext(input);
  const requiresEffect = yield* Effect.exit(feature.apply(replay.context));
  yield* requireAppFeature(
    Exit.isSuccess(requiresEffect),
    "app feature apply is replay-safe",
    Exit.isFailure(requiresEffect) ? Cause.pretty(requiresEffect.cause) : undefined,
  );
  yield* requireAppFeature(
    canonicalJson(clones) === canonicalJson(replay.clones),
    "app feature clone requests are replay-safe",
    { first: clones, second: replay.clones },
  );
  const firstMutations = selectedMutations(first);
  const replayMutations = selectedMutations(replay);
  yield* requireAppFeature(
    canonicalJson(firstMutations) === canonicalJson(replayMutations),
    "app feature service mutations are replay-safe",
    { first: firstMutations, second: replayMutations },
  );

  // Declarations are proven deterministic and replay matches the first pass, so the first pass
  // stands for both.
  const contributes =
    Object.values(declarations).some((endpoints) => endpoints.length > 0) ||
    firstMutations.some((service) => service.mutated) ||
    clones.length > 0;

  switch (outcome) {
    case "contributes":
      yield* requireAppFeature(
        contributes,
        "app feature mutates at least one selected service draft, queues a clone, or declares an endpoint",
        { selectedNames, clones },
      );
      break;
    case "active-no-op":
      yield* requireAppFeature(!contributes, "active no-op feature makes no contributions", {
        selectedNames,
        declarations,
        mutations: firstMutations,
        clones,
      });
      break;
    default:
      outcome satisfies never;
  }

  input.onRecordedClones?.(clones);
});
