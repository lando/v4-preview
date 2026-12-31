import { LandofileValidationError } from "@lando/sdk/errors";
import { type LandofileShape, validationIssue } from "@lando/sdk/schema";
import type { ServiceTypeResolution } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { mergeLogSources } from "../services/log-sources.ts";
import { SECURITY_FEATURE_ID } from "../services/network-inject.ts";
import { CERTS_FEATURE_ID } from "../services/service-certs.ts";
import { HOST_PROXY_COMMAND_TARGETS } from "../subsystems/host-proxy/transport-feature.ts";
import { HOST_PROXY_FEATURE_ID } from "../subsystems/host-proxy/worker-service-plan.ts";
import { SSH_AGENT_FEATURE_ID } from "../subsystems/ssh/api.ts";
import { validateAuthoredAppMount } from "./authored.ts";
import { compileBuildSecrets } from "./authored-build-secrets.ts";
import type { MountAuthoringContext } from "./authored-mount-entry.ts";
import { validateAuthoredMounts } from "./authored-mounts.ts";
import { validateSecretFiles } from "./authored-secret-files.ts";
import { validateServicePullPolicy } from "./pull-policy.ts";
import { validateAuthoredProviderExtensions } from "./reserved-extensions.ts";
import { declaredServiceFeatures } from "./service-feature-input.ts";
import type { ResolvedServiceSeed } from "./service-seeds.ts";
import { authoredStorageScopes, rejectGlobalScope } from "./storage.ts";

/** These declarations are replaced by planner-owned configuration during composition. */
export const plannerSeededFeatureIds = (base: ServiceTypeResolution["base"]): ReadonlySet<string> =>
  new Set([SSH_AGENT_FEATURE_ID, SECURITY_FEATURE_ID, ...(base === "lando" ? [CERTS_FEATURE_ID] : [])]);

export const validateServiceSeed = Effect.fnUntraced(function* (input: {
  readonly seed: ResolvedServiceSeed;
  readonly context: MountAuthoringContext;
  readonly landofilePath: string;
  readonly secrets: LandofileShape["secrets"];
  readonly includeHostProxy: boolean;
}) {
  const { seed, context, landofilePath, secrets, includeHostProxy } = input;
  const { appRoot } = context;
  const errors: LandofileValidationError[] = [];
  if (
    seed.service.sqlite !== undefined &&
    (seed.resolution.connection !== undefined || seed.resolution.nonSqlCreds !== undefined)
  ) {
    const message =
      "SQLite cannot coexist with a service type that publishes database connections or non-SQL credentials.";
    const suggestion =
      "Remove sqlite from this service, or move it to a separate app service without published credentials.";
    errors.push(
      new LandofileValidationError({
        message,
        file: landofilePath,
        remediation: suggestion,
        issues: [{ ...validationIssue(["services", seed.name, "sqlite"], message), suggestion }],
      }),
    );
  }
  if (seed.resolution.connection !== undefined && seed.resolution.nonSqlCreds !== undefined) {
    const message = "A service type must publish either connection or nonSqlCreds, not both.";
    errors.push(
      new LandofileValidationError({
        message,
        file: landofilePath,
        remediation: "Update the service type to publish one canonical credential source.",
        issues: [validationIssue(["services", seed.name], message)],
      }),
    );
  }
  const storage = authoredStorageScopes(appRoot, seed.name, seed.resolution.normalizedConfig);
  if (storage.invalidCacheEntry !== undefined) errors.push(storage.invalidCacheEntry);
  if (storage.globalEntry !== undefined)
    yield* Effect.fail(rejectGlobalScope(seed.name, storage.globalEntry));
  const logs = mergeLogSources({
    appRoot,
    serviceName: seed.name,
    base: seed.resolution.base,
    typeSources: seed.resolution.logSources ?? [],
    userSources: seed.authoredService.logs ?? [],
  });
  if (Result.isFailure(logs)) errors.push(logs.failure);
  const mount = validateAuthoredAppMount(seed.service, appRoot, seed.name);
  if (mount !== undefined) errors.push(mount);
  const extension = validateAuthoredProviderExtensions({
    file: landofilePath,
    serviceName: seed.name,
    providers: seed.service.providers,
  });
  if (extension !== undefined) errors.push(extension);
  const pullPolicy = validateServicePullPolicy(seed.service, seed.name, landofilePath);
  if (pullPolicy !== undefined) errors.push(pullPolicy);
  const hostProxy = declaredServiceFeatures(seed.resolution, false, includeHostProxy).featureRefs.some(
    (feature) => feature.id === HOST_PROXY_FEATURE_ID,
  );
  const mounts = validateAuthoredMounts(
    hostProxy ? { ...context, commandTargets: HOST_PROXY_COMMAND_TARGETS } : context,
    seed.resolution.normalizedConfig,
    seed.service.storage,
    seed.service.appMount,
  );
  if (mounts !== undefined) errors.push(mounts);
  errors.push(...validateSecretFiles(context, secrets, seed.service, seed.resolution.connection));
  const buildSecrets = compileBuildSecrets(context, secrets, seed.service.build);
  if (buildSecrets instanceof LandofileValidationError) errors.push(buildSecrets);
  return { errors, logSources: Result.isSuccess(logs) ? logs.success : [] };
});
