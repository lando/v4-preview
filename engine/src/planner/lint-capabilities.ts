import {
  type CapabilityError,
  LandofileValidationError,
  type PublicationUnsupportedError,
} from "@lando/sdk/errors";
import {
  ConfigLintRule,
  ServiceName,
  type ServicePlan,
  type ValidationIssuePath,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { Effect, Predicate, Result } from "effect";
import { routerEnabledFrom } from "../config/router-config.ts";
import { isEphemeralStep } from "../operations/event-step-availability.ts";
import { isComposeBuild } from "../services/compose-build-artifact.ts";
import { mergeComposeKnobs } from "../services/compose-knobs.ts";
import { runtimeFollowLogSources } from "../services/redirect-log-sources.ts";
import { resolveGpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { SSH_AGENT_FEATURE_ID } from "../subsystems/ssh/api.ts";
import { resolveSshAgentIntent } from "../subsystems/ssh/intent.ts";
import { compileBuildSecrets } from "./authored-build-secrets.ts";
import { compileAuthoredMounts } from "./authored-mounts.ts";
import { compileSecretFiles, plannedSecretFiles } from "./authored-secret-files.ts";
import { buildSecretCapabilityErrors } from "./build-secret-capabilities.ts";
import {
  type ProviderAlternative,
  appFeatureCapabilityError,
  assertAuthoredNetworksSupported,
  assertComposeKnobsSupported,
  assertComposePreservedPathsSupported,
  assertComposeProjectFieldsSupported,
  assertComposeServiceFieldsSupported,
  providerSatisfiesCapability,
} from "./compose-capabilities.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { mergeComposeExtension } from "./extensions.ts";
import { normalizeNetworks } from "./networks.ts";
import { servicePullPolicy } from "./pull-policy.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import {
  agentSocketCapabilityErrors,
  assertEphemeralStepsSupported,
  assertRouteNetworkingSupported,
  assertServiceInitSupported,
  mountResourceIntent,
  publicationCapabilityError,
  requiredLogSourceCapabilityError,
  serviceResourceCapabilityErrors,
} from "./resource-capabilities.ts";
import { secretFileCapabilityErrors } from "./secret-file-capabilities.ts";

type CapabilityIssue = PlannerIssue & { readonly severity?: "error" | "warning" };

export const capabilityPath = (
  error: CapabilityError | PublicationUnsupportedError,
  resolution: ResolvedLandofile,
): ValidationIssuePath => {
  const prefix = error.service === undefined ? [] : ["services", error.service];
  if (error._tag === "PublicationUnsupportedError") return [...prefix, "endpoints"];
  if (error.key !== undefined) {
    if (error.capability === "authoredNetworks") {
      const service = resolution.services.find(
        (seed) => seed.service.networks?.default?.aliases !== undefined,
      );
      return service === undefined
        ? ["networks"]
        : ["services", service.name, "networks", "default", "aliases"];
    }
    if (error.key === "depends_on.*.restart") {
      const service = resolution.services.find((seed) => seed.name === error.service);
      const dependency = service?.service.depends_on?.find((entry) => entry.restart !== undefined);
      return dependency === undefined
        ? [...prefix, "depends_on"]
        : [...prefix, "depends_on", dependency.service, "restart"];
    }
    return [...prefix, ...error.key.split(".")];
  }
  const field = {
    artifactBuild: "build",
    artifactPull: "pull_policy",
    bindMounts: "appMount",
    persistentStorage: "storage",
    sharedCrossAppNetwork: "routes",
    serviceInit: "init",
  }[error.capability];
  return field === undefined ? prefix : [...prefix, field];
};

export const lintCapabilityIssues = Effect.fn("AppPlanner.lintCapabilities")(function* (
  resolution: ResolvedLandofile,
  alternatives: ReadonlyArray<ProviderAlternative>,
): Effect.fn.Return<readonly CapabilityIssue[]> {
  const { placement, provider, landofile } = resolution;
  if (placement === undefined)
    return [
      {
        rule: ConfigLintRule.LandofileCapability,
        severity: "warning",
        path: ["provider"],
        message: `Provider ${provider} has no offline capability declaration; final planning and capability checks run at lando start.`,
        suggestion:
          "Install or select a provider with an offline capability declaration, or run lando start to check runtime capabilities.",
      },
    ];
  const { capabilities } = placement;
  const context = { provider, capabilities, alternatives };
  const issues: CapabilityIssue[] = [];
  const ssh = resolveSshAgentIntent({ landofile, globalConfig: resolution.globalConfig });
  const gpg = resolveGpgAgentIntent({ landofile, globalConfig: resolution.globalConfig });
  const record = (
    error: CapabilityError | PublicationUnsupportedError,
    path = capabilityPath(error, resolution),
  ) =>
    issues.push({
      rule: ConfigLintRule.LandofileCapability,
      severity: "error",
      path,
      message: error.message,
      ...(error.remediation === undefined ? {} : { suggestion: error.remediation }),
    });
  const check = Effect.fnUntraced(function* (assertion: Effect.Effect<void, CapabilityError>) {
    const result = yield* assertion.pipe(Effect.result);
    if (Result.isFailure(result)) record(result.failure);
  });
  for (const seed of resolution.services) {
    const name = ServiceName.make(seed.name);
    const base: Pick<ServicePlan, "name" | "extensions"> = { name, extensions: {} };
    const view = mergeComposeKnobs(mergeComposeExtension(base, seed.service), seed.service);
    const compose = view.extensions.compose;
    if (Predicate.isObject(compose))
      for (const [key, value] of Object.entries(compose)) {
        const services = { [name]: { name, extensions: { compose: { [key]: value } } } };
        yield* check(assertComposeKnobsSupported(context, services));
        yield* check(assertComposeServiceFieldsSupported(context, services));
        yield* check(assertComposePreservedPathsSupported(context, services));
      }
    const config = seed.resolution.normalizedConfig;
    yield* check(
      assertServiceInitSupported(provider, capabilities, {
        [name]: { name, init: config.init },
      }),
    );
    if (config.init === undefined && capabilities.serviceInit !== true)
      issues.push({
        rule: ConfigLintRule.LandofileCapability,
        severity: "warning",
        path: ["services", name, "init"],
        message: `Provider ${provider} does not declare native init support; effective init for service ${name} depends on feature contributions.`,
        suggestion:
          "Final planning validates effective init after earlier lint errors are resolved. Set init: false to explicitly opt out, or select a provider with native init support.",
      });
    const compiledMounts = compileAuthoredMounts(
      {
        appRoot: resolution.appRoot,
        appSlug: resolution.appSlug,
        serviceName: name,
        configs: landofile.configs,
      },
      config,
      seed.service.storage,
    );
    const mounts = compiledMounts instanceof LandofileValidationError ? [] : compiledMounts.mounts;
    const secretFiles = compileSecretFiles(
      { appRoot: resolution.appRoot, serviceName: name },
      landofile.secrets,
      seed.service.secrets,
    );
    if (!(secretFiles instanceof LandofileValidationError))
      for (const error of secretFileCapabilityErrors(context, {
        [name]: { name, extensions: view.extensions, mounts, ...plannedSecretFiles(secretFiles) },
      }))
        record(error);
    const buildSecrets = compileBuildSecrets(
      { appRoot: resolution.appRoot, serviceName: name },
      landofile.secrets,
      seed.service.build,
    );
    if (!(buildSecrets instanceof LandofileValidationError))
      for (const error of buildSecretCapabilityErrors(context, { [name]: { name, buildSecrets } }))
        record(error);
    const projection = resolution.endpointProjection.services.get(seed.name);
    const endpoints = projection?.endpoints;
    const publicationError = publicationCapabilityError(provider, capabilities, {
      name,
      published:
        endpoints?._tag === "Available" && endpoints.value.some((endpoint) => endpoint.kind === "published"),
    });
    if (publicationError !== undefined)
      record(publicationError, ["services", name, config.ports === undefined ? "endpoints" : "ports"]);
    for (const source of runtimeFollowLogSources(seed.logSources).filter(
      (source) => source.required === true,
    )) {
      const error = requiredLogSourceCapabilityError(provider, capabilities, { name, id: String(source.id) });
      if (error !== undefined) record(error, ["services", name, "logs"]);
    }
    const preparation = projection?.preparation;
    for (const error of agentSocketCapabilityErrors(provider, capabilities, {
      name,
      hostSsh:
        ssh.mode === "host" &&
        preparation?._tag === "Available" &&
        preparation.value.features.some((feature) => feature.id === SSH_AGENT_FEATURE_ID),
      gpgForward: gpg.forward && seed.resolution.base === "lando",
    }))
      record(error, error.feature === "lando.gpg-agent" ? ["gpgAgent", "forward"] : ["sshAgent"]);
    const pullPolicy = servicePullPolicy(config);
    const mountIntent = mountResourceIntent(mounts);
    for (const error of serviceResourceCapabilityErrors(provider, capabilities, {
      name,
      bindMounts: (seed.resolution.base === "lando" && config.appMount !== false) || mountIntent.bindMounts,
      artifactBuild: config.build !== undefined && isComposeBuild(config.build),
      persistentStorage: mountIntent.persistentStorage,
      ...(pullPolicy === undefined ? {} : { pullPolicy }),
    }))
      record(error);
  }
  if (landofile.configs !== undefined)
    yield* check(assertComposeProjectFieldsSupported(context, { compose: { configs: landofile.configs } }));
  const normalized = yield* normalizeNetworks({
    landofile,
    provenance: resolution.provenance,
    services: Object.fromEntries(resolution.services.map((seed) => [seed.name, seed.service])),
    appRoot: resolution.appRoot,
    perAppBridge: resolution.appSlug !== "global",
  }).pipe(Effect.result);
  if (Result.isSuccess(normalized))
    yield* check(
      assertAuthoredNetworksSupported(
        provider,
        capabilities,
        landoNetworkingPlan({
          slug: resolution.appSlug,
          serviceNames: resolution.services.map((seed) => seed.name),
          perAppBridge: resolution.appSlug !== "global",
          sharedCrossAppNetwork: capabilities.sharedCrossAppNetwork,
          ...normalized.success,
        }),
      ),
    );
  else
    for (const issue of normalized.failure.issues)
      issues.push({ ...issue, rule: ConfigLintRule.LandofileNetwork });
  yield* check(
    assertRouteNetworkingSupported(
      provider,
      capabilities,
      routerEnabledFrom(resolution.globalConfig?.router, landofile.router) &&
        [...resolution.routes.values()].some((routes) => (routes?.length ?? 0) > 0),
    ),
  );
  yield* check(
    assertEphemeralStepsSupported(
      provider,
      capabilities,
      Object.values(landofile.events ?? {}).some((steps) => (steps ?? []).some(isEphemeralStep)),
    ),
  );
  for (const { feature } of resolution.endpointProjection.preparedApp.activations) {
    for (const capability of feature.definition.requires?.providerCapabilities ?? []) {
      if (!providerSatisfiesCapability(capabilities, capability))
        record(appFeatureCapabilityError(provider, feature.id, capability));
    }
  }
  return issues;
});
