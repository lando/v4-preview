import * as os from "node:os";
import type { NormalizedRoute } from "@lando/landofile/route-normalize";
import {
  LandofileValidationError,
  type PluginLoadError,
  type PluginManifestError,
  ServiceTypeCollisionError,
} from "@lando/sdk/errors";
import type {
  BuildSecretPlan,
  EndpointPlan,
  LogSource,
  ServiceConfig,
  ServicePlan,
  StorageScope,
} from "@lando/sdk/schema";
import { canonicalImageReference, validationIssue } from "@lando/sdk/schema";
import type {
  PluginRegistry,
  ServiceType,
  ServiceTypeHostFacts,
  ServiceTypeResolution,
} from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import type { AppFeatureServiceDraft } from "../services/app-feature.ts";
import { L337_BASE_DEFAULT_FEATURE_IDS } from "../services/base/l337.ts";
import { LANDO_BASE_DEFAULT_FEATURE_IDS } from "../services/base/lando.ts";
import { isComposeBuild } from "../services/compose-build-artifact.ts";
import type { ApplicationConfig, PreparedServiceComposition } from "../services/feature-preparation.ts";
import type { AuthoredSecretFile } from "./authored-secret-files.ts";
import { type ReadEnvFile, envFileCacheInput } from "./env-files.ts";
import type { ServiceHomeIntent } from "./home.ts";
import type { ServiceConfigSource } from "./service-config-files.ts";

export { servicePlanError, serviceTypeCollision } from "./service-errors.ts";

export type ContributionRef = string | { readonly id: string };

export const contributionId = (entry: ContributionRef): string =>
  typeof entry === "string" ? entry : entry.id;

const imageIs = (image: string | undefined, name: string): boolean =>
  image === name || image?.startsWith(`${name}:`) === true;

export const serviceTypeFor = (
  name: string,
  service: ServiceConfig,
  registeredTypeIds: readonly string[],
): string => {
  if (service.type !== undefined) return service.type;
  const image = service.image;
  if (image?.startsWith("node:26")) return "node:26";
  if (image?.startsWith("node:24")) return "node:24";
  if (image?.startsWith("node:22")) return "node:22";
  if (image?.startsWith("node:")) return "node:lts";
  if (imageIs(image, "postgres")) return "postgres";
  if (imageIs(image, "mysql")) return "mysql";
  if (imageIs(image, "mariadb")) return "mariadb";
  if (imageIs(image, "redis")) return "redis";
  if (imageIs(image, "nginx")) return "nginx";
  if (imageIs(image, "httpd")) return "apache";
  if (image?.startsWith("php:8.2")) return "php:8.2";
  if (image?.startsWith("php:8.3")) return "php:8.3";
  if (image !== undefined) {
    const language = /^docker\.io\/library\/(python|ruby|golang):(\d+\.\d+)(?=$|[.@-])/u.exec(
      canonicalImageReference(image),
    );
    if (language !== null) {
      const [, repository, version] = language;
      const inferred = `${repository === "golang" ? "go" : repository}:${version}`;
      if (registeredTypeIds.includes(inferred)) return inferred;
    }
  }
  const hasArtifact = image !== undefined || (service.build !== undefined && isComposeBuild(service.build));
  if (hasArtifact && !registeredTypeIds.includes(name)) return "lando";
  return name;
};

interface LoadedServiceType {
  readonly serviceType: ServiceType;
  readonly version: string | undefined;
}

export const loadServiceTypeWithVersion = (
  pluginRegistry: Context.Service.Shape<typeof PluginRegistry>,
  reference: string,
): Effect.Effect<LoadedServiceType, PluginLoadError | PluginManifestError | ServiceTypeCollisionError> =>
  pluginRegistry.loadServiceType(reference).pipe(
    Effect.map((serviceType) => {
      const lastColon = reference.lastIndexOf(":");
      const version =
        lastColon > 0 && serviceType.versions !== undefined ? reference.slice(lastColon + 1) : undefined;
      return { serviceType, version };
    }),
    Effect.catch((error) => {
      if (error instanceof ServiceTypeCollisionError) return Effect.fail(error);
      const lastColon = reference.lastIndexOf(":");
      if (lastColon <= 0) return Effect.fail(error);
      const typeName = reference.slice(0, lastColon);
      const version = reference.slice(lastColon + 1);
      if (version.length === 0) return Effect.fail(error);
      return pluginRegistry
        .loadServiceType(typeName)
        .pipe(Effect.map((serviceType) => ({ serviceType, version })));
    }),
  );

export const resolvePinnedArtifactTag = (
  appRoot: string,
  serviceName: string,
  serviceType: ServiceType,
  version: string | undefined,
): Effect.Effect<string | undefined, LandofileValidationError> => {
  if (version === undefined) return Effect.succeed(undefined);
  const declaredVersions = serviceType.versions;
  if (declaredVersions === undefined || declaredVersions.length === 0) {
    return Effect.fail(
      new LandofileValidationError({
        message: `Service ${serviceName} requests version ${version} of service type ${serviceType.id}, but that ServiceType does not publish any supported versions. Use the bare type ${serviceType.id} or choose a ServiceType with shipped version metadata.`,
        remediation: `Use the bare type ${serviceType.id} or choose a ServiceType with shipped version metadata.`,
        file: appRoot,
        issues: [
          validationIssue(
            ["services", serviceName, "type"],
            `Service ${serviceName} requests version ${version} of service type ${serviceType.id}, but that ServiceType does not publish any supported versions. Use the bare type ${serviceType.id} or choose a ServiceType with shipped version metadata.`,
          ),
        ],
      }),
    );
  }
  if (!declaredVersions.includes(version)) {
    return Effect.fail(
      new LandofileValidationError({
        message: `Service ${serviceName} requests unsupported version ${version} of service type ${serviceType.id}. Supported versions: ${[...declaredVersions].sort().join(", ")}.`,
        remediation: `Choose a supported version: ${[...declaredVersions].sort().join(", ")}.`,
        file: appRoot,
        issues: [
          validationIssue(
            ["services", serviceName, "type"],
            `Service ${serviceName} requests unsupported version ${version} of service type ${serviceType.id}. Supported versions: ${[...declaredVersions].sort().join(", ")}.`,
          ),
        ],
      }),
    );
  }
  const pinned = serviceType.artifacts?.[version];
  if (pinned !== undefined) return Effect.succeed(pinned);
  return Effect.fail(
    new LandofileValidationError({
      message: `Service type ${serviceType.id} declares supported version ${version} but does not publish an artifact for supported version ${version}. Fix the ServiceType metadata before using this version.`,
      remediation: "Fix the ServiceType metadata before using this version.",
      file: appRoot,
      issues: [
        validationIssue(
          ["services", serviceName, "type"],
          `Service type ${serviceType.id} declares supported version ${version} but does not publish an artifact for supported version ${version}. Fix the ServiceType metadata before using this version.`,
        ),
      ],
    }),
  );
};

export const unsupportedServiceType = (
  appRoot: string,
  serviceName: string,
  serviceType: string,
  registeredTypeIds: ReadonlyArray<string>,
) => {
  const colonIdx = serviceType.indexOf(":");
  const prefix = colonIdx > 0 ? serviceType.slice(0, colonIdx + 1) : null;
  const familyMatches = prefix === null ? [] : registeredTypeIds.filter((id) => id.startsWith(prefix)).sort();
  let remediation = "";
  if (familyMatches.length > 0) {
    remediation = ` Supported alternatives: ${familyMatches.join(", ")}.`;
  } else if (registeredTypeIds.length > 0) {
    remediation = ` Registered service types: ${[...registeredTypeIds].sort().join(", ")}.`;
  }
  return new LandofileValidationError({
    message: `Unsupported service type ${serviceType} for service ${serviceName}.${remediation}`,
    remediation:
      remediation.trim() || "Install a plugin that provides this service type, or choose a registered type.",
    file: appRoot,
    issues: [
      validationIssue(
        ["services", serviceName, "type"],
        `Unsupported service type ${serviceType} for service ${serviceName}.${remediation}`,
      ),
    ],
  });
};

export interface ResolvedService {
  readonly routes: ReadonlyArray<NormalizedRoute> | undefined;
  readonly name: string;
  readonly service: ServiceConfig;
  readonly authored: {
    readonly byStore: Map<string, AuthoredStorageInfo>;
    readonly globalEntry?: { readonly index: number; readonly store?: string };
    readonly invalidCacheEntry?: LandofileValidationError;
  };
  readonly serviceType: ServiceType;
  readonly resolution: ServiceTypeResolution;
  readonly logSources: ReadonlyArray<LogSource>;
  readonly plannedPort?: ServicePlan["plannedPort"];
  readonly prepared: PreparedServiceComposition;
  readonly endpointContributions: readonly EndpointPlan[];
  readonly applicationConfigs: ReadonlyMap<number, ApplicationConfig>;
  readonly resolvedArtifactTag: string | undefined;
  readonly envFileInputs: ReadonlyArray<ReadEnvFile>;
  readonly projectFiles: readonly import("./project-files.ts").PlannedProjectFile[];
  readonly configSourceInputs: ReadonlyArray<ServiceConfigSource>;
}

export const resolvedServiceCacheInput = (entry: ResolvedService) => ({
  name: entry.name,
  serviceType: entry.serviceType.id,
  base: entry.resolution.base,
  normalizedConfig: entry.resolution.normalizedConfig,
  tooling: entry.resolution.tooling ?? {},
  launchers: entry.resolution.launchers ?? {},
  connectionClientNames: entry.resolution.connectionClientNames ?? [],
  ...(entry.resolution.connection === undefined ? {} : { connection: entry.resolution.connection }),
  ...(entry.resolution.nonSqlCreds === undefined ? {} : { nonSqlCreds: entry.resolution.nonSqlCreds }),
  ...(entry.resolution.keyValueEndpoint === undefined
    ? {}
    : { keyValueEndpoint: entry.resolution.keyValueEndpoint }),
  ...(entry.resolution.generatedCertificateEndpoint === undefined
    ? {}
    : { generatedCertificateEndpoint: entry.resolution.generatedCertificateEndpoint }),
  logSources: entry.logSources,
  features: entry.prepared.features.map((feature) => ({
    id: feature.id,
    index: feature.index,
    priority: feature.definition.priority,
    // Generated feature config also carries service-owned contracts, such as data-version evidence.
    originalConfig: feature.originalRawConfig,
    applicationConfig: entry.applicationConfigs.get(feature.index) ?? { _tag: "Original" },
  })),
  envFileInputs: entry.envFileInputs.map(envFileCacheInput),
  projectFiles: entry.projectFiles.map((file) => ({
    path: file.path,
    present: file.present,
    ...(file.present ? { sha256: file.sha256 } : {}),
  })),
  metadata: entry.resolution.metadata ?? {},
  configSourceInputs: entry.configSourceInputs,
  ...(entry.serviceType.identity?.projectUserDefault === undefined
    ? {}
    : { launcherScopedIdentity: entry.serviceType.identity }),
  ...(entry.resolvedArtifactTag === undefined ? {} : { resolvedArtifactTag: entry.resolvedArtifactTag }),
});

export type AuthoredStorageInfo = {
  readonly scope: StorageScope;
  readonly kind: "data" | "cache";
  readonly key?: string;
};

export type PlannedServiceDraft = {
  readonly name: string;
  readonly extraArgsProcess?: Pick<ServicePlan, "command" | "entrypoint">;
  readonly dependencyEnvironments?: readonly import("@lando/sdk/schema").DependencyEnvironmentIntent[];
  /** Authored `build.prepare` steps, run by a generated job before the service starts. */
  readonly buildPrepare?: ReadonlyArray<Exclude<import("@lando/sdk/schema").BuildScriptStep, string>>;
  /**
   * Environment variable names a service feature left for the planner to fill
   * from this service's own primary concrete route hostname.
   */
  readonly routeHostnameEnv?: readonly string[];
  readonly authoredStorage: ServiceConfig["storage"];
  /**
   * The author's Landofile `command:` after type normalization and launcher
   * lowering, recorded only when the Landofile sets one, and the planned field
   * that runs it: a derived service runs it as its entrypoint. Supervision
   * compares that planned field against it.
   */
  readonly authoredCommand?: {
    readonly runsAs: "command" | "entrypoint";
    readonly argv: ServicePlan["command"];
  };
  readonly hostnames: ReadonlyArray<string>;
  readonly authoredArtifact: ServicePlan["artifact"];
  readonly pullPolicy: ServicePlan["pullPolicy"];
  readonly authored: ResolvedService["authored"];
  readonly homeIntent: ServiceHomeIntent;
  readonly draft: AppFeatureServiceDraft;
  /** A clone's own `user:`, kept apart from the inherited parent `user:`. */
  readonly cloneLocalUser?: string;
  readonly logSources: ReadonlyArray<LogSource>;
  readonly plannedPort?: ServicePlan["plannedPort"];
  readonly keyValueEndpoint?: ServicePlan["keyValueEndpoint"];
  readonly dotenv?: ServicePlan["dotenv"];
  readonly secretFiles?: readonly AuthoredSecretFile[];
  readonly buildSecrets?: readonly BuildSecretPlan[];
  readonly routes: ReadonlyArray<NormalizedRoute> | undefined;
  readonly extensions: ServicePlan["extensions"];
  /**
   * Service whose name keys this entry's service-scoped stores. Cloned
   * companions share their parent's stores, so store names must follow the
   * owner while identity, issue paths, and diagnostics keep the clone name.
   */
  readonly storeOwner?: string;
};

export const baseDefaultFeatureIds = (base: ServiceTypeResolution["base"]): ReadonlyArray<string> =>
  base === "lando" ? LANDO_BASE_DEFAULT_FEATURE_IDS : L337_BASE_DEFAULT_FEATURE_IDS;

export const resolveHostFacts = (): ServiceTypeHostFacts | undefined => {
  try {
    const userInfo = os.userInfo();
    return {
      os: process.platform,
      user: userInfo.username,
      uid: String(userInfo.uid),
      gid: String(userInfo.gid),
      home: userInfo.homedir,
      arch: process.arch,
    };
  } catch {
    return undefined;
  }
};
