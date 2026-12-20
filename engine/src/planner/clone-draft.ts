import {
  CLONED_SERVICE_PROVENANCE_KEY,
  type ProviderCapabilities,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { Predicate } from "effect";
import { catalogDatabaseKey } from "../operations/database-convergence/catalog.ts";
import type { AppFeatureServiceDraft, RecordedClonedService } from "../services/app-feature-types.ts";
import { mergeComposeKnobs } from "../services/compose-knobs.ts";
import { type DerivedStopField, derivedStopFieldsProvenance } from "./derived-source.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

const COMPOSE_PARENT_PROCESS_KEYS = [
  "ports",
  "expose",
  "healthcheck",
  "stop_signal",
  "stop_grace_period",
] as const;

const DERIVED_STOP_FIELDS = [
  "stop_signal",
  "stop_grace_period",
] as const satisfies ReadonlyArray<DerivedStopField>;

// These inputs can recreate a parent's network presence during finalization.
const CLONE_OMITTED_CONFIG_KEYS = [
  "certs",
  "endpoints",
  "expose",
  "healthcheck",
  "hostnames",
  "networks",
  "ports",
  "readiness",
  "routes",
  "stop_signal",
] as const;

const cloneConfig = (config: ServiceConfig, requestKeys: readonly string[] | undefined): ServiceConfig => {
  const omit = new Set<string>([...CLONE_OMITTED_CONFIG_KEYS, ...(requestKeys ?? [])]);
  return Object.fromEntries(Object.entries(config).filter(([key]) => !omit.has(key)));
};

type CloneDraftRequest = Omit<RecordedClonedService, "feature"> &
  (
    | { readonly feature: string; readonly authored?: never }
    | {
        readonly authored: { readonly config: ServiceConfig; readonly primary: boolean };
        readonly feature?: never;
      }
  );

interface CloneStopSettings {
  readonly stop_signal?: string | undefined;
  readonly stop_grace_period?: number | undefined;
}

const companionExtensions = (
  extensions: ServicePlan["extensions"],
  stop: CloneStopSettings,
): ServicePlan["extensions"] => {
  const composeExtension = extensions.compose;
  if (
    !Predicate.isObject(composeExtension) &&
    stop.stop_signal === undefined &&
    stop.stop_grace_period === undefined
  )
    return { ...extensions };
  const compose = { ...(Predicate.isObject(composeExtension) ? composeExtension : {}) };
  for (const key of COMPOSE_PARENT_PROCESS_KEYS) delete compose[key];
  if (stop.stop_signal !== undefined) compose.stop_signal = stop.stop_signal;
  if (stop.stop_grace_period !== undefined) compose.stop_grace_period = stop.stop_grace_period;
  return { ...extensions, compose };
};

const authoredStopSignal = (extensions: ServicePlan["extensions"]): string | undefined => {
  const compose = extensions.compose;
  return Predicate.isObject(compose) && typeof compose.stop_signal === "string"
    ? compose.stop_signal
    : undefined;
};

const authoredStopGracePeriod = (extensions: ServicePlan["extensions"]): number | undefined => {
  const compose = extensions.compose;
  return Predicate.isObject(compose) && typeof compose.stop_grace_period === "number"
    ? compose.stop_grace_period
    : undefined;
};

const inheritedBuildSteps = (
  parentDraft: PlannedServiceDraft["draft"],
  user: string | undefined,
): PlannedServiceDraft["draft"]["buildSteps"] =>
  parentDraft.buildSteps
    .filter((step) => step.phase !== "app")
    .map((step) => {
      if (user === undefined) return { ...step };
      // A clone's user override must not change the inherited build. With no
      // planned parent user, root is our fallback for the unknown image default.
      return { ...step, user: step.user ?? parentDraft.user ?? "root" };
    });

type CloneFieldRule<T, K extends keyof T> =
  | "inherit"
  | { readonly replace: T[K] }
  | (Record<never, never> extends Pick<T, K> ? "drop" : never);

/** A field added to either draft shape requires an explicit inheritance decision. */
type CloneFieldRules<T> = { readonly [K in keyof T]-?: CloneFieldRule<T, K> };

const cloneClassifiedFields = <T extends object>(parent: T, rules: CloneFieldRules<T>): T => {
  const clone: Record<PropertyKey, unknown> = {};
  for (const key of Object.keys(rules) as Array<keyof T>) {
    const rule = rules[key];
    if (rule === "drop") continue;
    if (rule === "inherit") {
      if (Object.hasOwn(parent, key)) clone[key] = parent[key];
      continue;
    }
    clone[key] = rule.replace;
  }
  // The mapped rule type proves the table covers every field; this assertion
  // only bridges the record the loop builds, which TypeScript cannot type.
  return clone as T;
};

export const clonePlannedDraft = (
  parent: PlannedServiceDraft,
  request: CloneDraftRequest,
  capabilities: Pick<ProviderCapabilities, "composeSpec" | "composeKnobs"> | undefined,
): PlannedServiceDraft => {
  const name = ServiceName.make(request.name);
  const parentDraft = parent.draft;
  const derived = request.authored;
  const { [CLONED_SERVICE_PROVENANCE_KEY]: _clonedBy, ...parentProvenance } = parentDraft.provenance ?? {};
  const environment = { ...parentDraft.environment, ...request.extraEnv };
  const {
    [catalogDatabaseKey]: _databaseIdentity,
    "@lando/core/certs": certs,
    ...inheritedExtensions
  } = parent.extensions;
  const stopSignalKnob =
    capabilities?.composeSpec === "native" &&
    capabilities.composeKnobs?.supported.includes("stop_signal") === true;
  const extensions = companionExtensions(derived === undefined ? parent.extensions : inheritedExtensions, {
    // A derived worker's own stop setting wins, falling back to its source's. A generated companion
    // replaces the server, whose image may specify its own shutdown signal.
    stop_signal:
      derived?.config.stop_signal ??
      (derived === undefined ? undefined : authoredStopSignal(parent.extensions)) ??
      (stopSignalKnob ? "SIGTERM" : undefined),
    stop_grace_period: derived?.config.stop_grace_period ?? authoredStopGracePeriod(parent.extensions),
  });
  const parentCertTargets = new Set<string>();
  // An entrypoint without a command replaces the image ENTRYPOINT and suppresses its CMD.
  const entrypoint =
    typeof request.command === "string" ? ["sh", "-c", request.command] : [...request.command];
  if (derived !== undefined) {
    if (Object.hasOwn(environment, "LANDO_SERVICE_NAME")) environment.LANDO_SERVICE_NAME = name;
    if (parentDraft.certs !== undefined || certs === "custom")
      for (const key of ["LANDO_SERVICE_CERT", "LANDO_SERVICE_KEY"]) {
        const target = environment[key];
        if (typeof target === "string") parentCertTargets.add(target);
        delete environment[key];
      }
  }
  const draftRules = {
    name: { replace: name },
    type: "inherit",
    serviceTypeId: "inherit",
    provider: "inherit",
    primary: { replace: derived?.primary ?? false },
    artifact: "inherit",
    command: "drop",
    launcherProjectUser: "drop",
    entrypoint: { replace: entrypoint },
    init: "inherit",
    environment: { replace: environment },
    connection: "drop",
    nonSqlCreds: "drop",
    sqlite: "drop",
    user: request.user === undefined ? "inherit" : { replace: request.user },
    workingDirectory: "inherit",
    appMount: parentDraft.appMount === undefined ? "drop" : { replace: { ...parentDraft.appMount } },
    mounts: {
      replace: parentDraft.mounts
        .filter((mount) => !parentCertTargets.has(mount.target))
        .map((mount) => ({ ...mount })),
    },
    featureIds: "inherit",
    buildSteps: {
      replace: [
        ...inheritedBuildSteps(parentDraft, request.user),
        ...(request.extraBuildSteps ?? []).map((step) => ({ ...step })),
      ],
    },
    extensions: "inherit",
    storage: { replace: parentDraft.storage.map((entry) => ({ ...entry })) },
    // Derived `from:` workers can start cold without their source, so they inherit
    // its storage-ownership intents. Generated companions always apply alongside
    // their parent, which owns initialization of shared stores.
    storageOwnership: derived === undefined ? "drop" : "inherit",
    endpoints: { replace: [] },
    dependsOn: {
      replace: [
        ...parentDraft.dependsOn.map((dependency) => ({ ...dependency })),
        ...(derived === undefined
          ? [
              {
                service: ServiceName.make(parent.name),
                condition: "service_started" as const,
                required: true,
              },
            ]
          : []),
      ],
    },
    // Explicitly disable any image HEALTHCHECK aimed at the parent's server.
    healthcheck: { replace: { kind: "none", intervalSeconds: 10, timeoutSeconds: 5, retries: 5 } },
    readiness: "drop",
    readinessSource: "drop",
    listenerAuthority: "drop",
    dataVersion: "drop",
    dataVersionProcess: "drop",
    certs: "drop",
    hostAliases: { replace: parentDraft.hostAliases.map((alias) => ({ ...alias })) },
    provenance: {
      replace:
        request.authored === undefined
          ? {
              ...parentProvenance,
              [CLONED_SERVICE_PROVENANCE_KEY]: { feature: request.feature, from: request.from },
            }
          : {
              ...parentProvenance,
              derivedFrom: request.from,
              ...derivedStopFieldsProvenance(
                DERIVED_STOP_FIELDS.filter((field) => derived?.config[field] !== undefined),
              ),
            },
    },
    serviceName: { replace: request.name },
    serviceType: "inherit",
    base: "inherit",
    framework: "inherit",
    normalizedConfig: {
      replace: {
        ...cloneConfig(parentDraft.normalizedConfig, request.omitConfigKeys),
        ...(request.user === undefined ? {} : { user: request.user }),
      },
    },
    resolutionMetadata: "inherit",
  } satisfies CloneFieldRules<AppFeatureServiceDraft>;
  const plannedRules = {
    name: { replace: name },
    dependencyEnvironments: "inherit",
    buildPrepare: "drop",
    routeHostnameEnv: derived === undefined ? "drop" : "inherit",
    extraArgsProcess: "drop",
    dataVersionProcess: "drop",
    authoredStorage: "inherit",
    // A derived service runs its author's command; a companion runs a feature's.
    authoredCommand:
      derived === undefined ? "drop" : { replace: { runsAs: "entrypoint", argv: [...entrypoint] } },
    hostnames: { replace: [] },
    authoredArtifact: "inherit",
    pullPolicy: "inherit",
    authored: "inherit",
    // A different principal can't share the parent's home, nor prepare its own in the inherited layers.
    homeIntent:
      request.user === undefined
        ? "inherit"
        : { replace: { serviceType: parent.homeIntent.serviceType, home: false } },
    draft: { replace: cloneClassifiedFields(parentDraft, draftRules) },
    logSources: { replace: [] },
    plannedPort: "drop",
    dotenv: "drop",
    routes: { replace: undefined },
    extensions: {
      replace:
        derived === undefined ? extensions : mergeComposeKnobs({ extensions }, derived.config).extensions,
    },
    storeOwner: { replace: parent.name },
  } satisfies CloneFieldRules<PlannedServiceDraft>;
  return cloneClassifiedFields(parent, plannedRules);
};

export const networksWithoutAliases = (
  networks: ServiceConfig["networks"] | undefined,
): ServiceConfig["networks"] | undefined =>
  networks === undefined
    ? undefined
    : Object.fromEntries(
        Object.entries(networks).map(([key, attachment]) => {
          const { aliases: _aliases, ...membership } = attachment;
          return [key, membership];
        }),
      );
