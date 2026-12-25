import { AUTHORED_BUILD_STEP_PREFIX } from "@lando/container-runtime/authored-build-step";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileValidationError, ServiceFeatureError } from "@lando/sdk/errors";
import {
  type LandofileShape,
  type ServiceConfig,
  canonicalSqlitePath,
  isValidImageReference,
  sameImageReference,
  serviceAppMount,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";
import { catalogDatabaseKey } from "../operations/database-convergence/catalog.ts";
import { applyAuthoredDependencies } from "../services/authored-dependencies.ts";
import { composeBuildToArtifact, isComposeBuild } from "../services/compose-build-artifact.ts";
import { mergeComposeKnobs } from "../services/compose-knobs.ts";
import { dataVersionProcessWithExtraArgs } from "../services/data-version.ts";
import type { PreFinalizationServicePlan } from "../services/draft.ts";
import { applyPreparedService } from "../services/feature.ts";
import { compileBuildSecrets } from "./authored-build-secrets.ts";
import { authoredGitAcquisitions, authoredSourceConflict } from "./authored-build-sources.ts";
import type { MountAuthoringContext } from "./authored-mount-entry.ts";
import { compileAuthoredMounts } from "./authored-mounts.ts";
import { applyAuthoredHealthcheck } from "./authored-probes.ts";
import { compileSecretFiles } from "./authored-secret-files.ts";
import { resolveServiceDotenv } from "./dotenv.ts";
import {
  SERVICE_FEATURES_EXTENSION_KEY,
  mergeComposeExtension,
  normalizeBuildScripts,
  serviceFeatureBuildSteps,
  serviceFeatureExtension,
  toAppFeatureDraft,
} from "./extensions.ts";
import { appendExtraArgs } from "./extra-args.ts";
import { serviceHomeIntent } from "./home.ts";
import { servicePullPolicy } from "./pull-policy.ts";
import { validateAuthoredProviderExtensions } from "./reserved-extensions.ts";
import { withPhpConfigIdentity } from "./service-config-files.ts";
import { type PlannedServiceDraft, type ResolvedService, servicePlanError } from "./service-types.ts";
import { plannedContainerDestination } from "./storage.ts";

export { applyAuthoredHealthcheck } from "./authored-probes.ts";

export const validateAuthoredAppMount = (
  service: ServiceConfig,
  appRoot: string,
  serviceName: string,
): LandofileValidationError | undefined => {
  const authored = service.appMount;
  if (authored === undefined || authored === false) return;
  const target = plannedContainerDestination(authored.target, appRoot, [
    "services",
    serviceName,
    "appMount",
    "target",
  ]);
  if (!(target instanceof LandofileValidationError)) return;
  return new LandofileValidationError({
    message: target.message,
    remediation:
      "Set appMount to an absolute container path such as /app, or false to disable the app mount.",
    file: target.file,
    issues: target.issues.map((issue) => ({
      ...issue,
      suggestion:
        "Set appMount to an absolute container path such as /app, or false to disable the app mount.",
    })),
  });
};

export const applyAuthoredSqlite = Effect.fnUntraced(function* (
  servicePlan: PreFinalizationServicePlan,
  service: ServiceConfig,
  appRoot: string,
): Effect.fn.Return<PreFinalizationServicePlan, LandofileValidationError> {
  if (service.sqlite === undefined) return servicePlan;
  const conflict = servicePlan.connection !== undefined || servicePlan.nonSqlCreds !== undefined;
  if (conflict || serviceAppMount(servicePlan) === undefined) {
    const message = conflict
      ? "SQLite cannot coexist with database connections or non-SQL credentials."
      : "SQLite requires an app mount on the service.";
    const suggestion = conflict
      ? "Move sqlite to a separate app service without published credentials."
      : "Enable an app mount on this service, or move sqlite to a service that mounts the app.";
    return yield* Effect.fail(
      new LandofileValidationError({
        message,
        file: appRoot,
        remediation: suggestion,
        issues: [{ ...validationIssue(["services", servicePlan.name, "sqlite"], message), suggestion }],
      }),
    );
  }
  const { connection: _connection, nonSqlCreds: _nonSqlCreds, ...filePlan } = servicePlan;
  return { ...filePlan, sqlite: { path: canonicalSqlitePath(service.sqlite.path) } };
});

export { applyAuthoredDependencies } from "../services/authored-dependencies.ts";

const JsonFrontend = Schema.fromJsonString(Schema.Struct({ syntax: Schema.String }));

/** The syntax frontend BuildKit would run: a `#` directive, else a `//` one, else a JSON `syntax` key. */
const syntaxFrontend = (source: string): string | undefined =>
  /^(?:#[ \t]*(?:escape|check)[ \t]*=[^\n]*\n)*#[ \t]*syntax[ \t]*=[ \t]*(\S+)/iu.exec(source)?.[1] ??
  /^(?:\/\/[ \t]*(?:escape|check)[ \t]*=[^\n]*\n)*\/\/[ \t]*syntax[ \t]*=[ \t]*(\S+)/iu.exec(source)?.[1] ??
  Option.getOrUndefined(Schema.decodeUnknownOption(JsonFrontend)(source))?.syntax;

const hasDockerfileFrom = (inline: string): boolean => {
  const source = inline.replace(/^\uFEFF/u, "").replace(/^#![^\n]*(?:\n|$)/u, "");
  // Another syntax frontend defines its own grammar, which may not have FROM.
  const frontend = syntaxFrontend(source);
  if (frontend !== undefined && !/(?:^|\/)docker\/dockerfile(?:[:@]|$)/u.test(frontend)) return true;
  const backtickEscape =
    /^(?:#[ \t]*(?:syntax|check)[ \t]*=[^\r\n]*\r?\n)*#[ \t]*escape[ \t]*=[ \t]*`[ \t]*(?:\r?\n|$)/iu.test(
      source,
    );
  const continuation = backtickEscape ? /(^|[^`\r\n])`[ \t]*\r?\n/gmu : /(^|[^\\\r\n])\\[ \t]*\r?\n/gmu;
  const instructions = source.replace(/^[ \t]*(?:#[^\r\n]*)?\r?\n/gmu, "").replace(continuation, "$1");
  // This is an instruction-presence check, not a parser. Ambiguous heredoc lines stay builder-owned.
  return /^[ \t]*FROM[ \t]+\S/imu.test(instructions);
};

/** Validate materialized build text before a cached plan can bypass authored checks. */
export const validateAuthoredInlineDockerfiles = Effect.fnUntraced(function* (
  services: readonly ResolvedService[],
  file: string,
): Effect.fn.Return<void, LandofileValidationError> {
  const missing = services.flatMap(({ name, service: { build } }) => {
    if (build === undefined || !isComposeBuild(build) || build.dockerfileInline === undefined) return [];
    const inline = build.dockerfileInline;
    if (hasDockerfileFrom(inline)) return [];
    const ref = inline.trim();
    const image = isValidImageReference(ref) ? `image: ${ref}` : undefined;
    const message =
      image === undefined
        ? "The inline Dockerfile has no FROM instruction."
        : `The inline Dockerfile has no FROM instruction. Use ${image} to run that image directly.`;
    const remediation =
      image === undefined
        ? "Add a base image to build.dockerfile_inline, for example FROM alpine:3.22 before the first build step."
        : `Set ${image} on the service. Remove its build block, or keep only artifact, prepare, and app steps.`;
    return [{ name, message, remediation }];
  });
  const [first, ...others] = missing;
  if (first === undefined) return;
  return yield* new LandofileValidationError({
    message:
      others.length === 0
        ? first.message
        : `The inline Dockerfiles of these services have no FROM instruction: ${missing.map(({ name }) => name).join(", ")}.`,
    file,
    remediation:
      others.length === 0
        ? first.remediation
        : "Fix each listed service: name a base image with FROM, or use image.",
    issues: missing.map(({ name, message, remediation }) => ({
      ...validationIssue(["services", name, "build", "dockerfile_inline"], message, remediation),
      rule: "landofile.validation",
      reason: "build.dockerfile-missing-from",
    })),
  });
});

export const planServiceDrafts = Effect.fn("AppPlanner.planServices")(function* (input: {
  readonly landofilePath?: string;
  readonly landofile: Pick<LandofileShape, "secrets">;
  readonly resolvedServices: ReadonlyArray<ResolvedService>;
  readonly mountContext: Omit<MountAuthoringContext, "serviceName">;
}): Effect.fn.Return<ReadonlyArray<PlannedServiceDraft>, LandofileValidationError> {
  const { appRoot } = input.mountContext;
  const plannedServiceDrafts: PlannedServiceDraft[] = [];
  for (const {
    name,
    service,
    authored,
    serviceType,
    resolution,
    logSources,
    plannedPort,
    prepared,
    endpointContributions,
    applicationConfigs,
    routes,
    resolvedArtifactTag,
    configSourceInputs,
  } of input.resolvedServices) {
    const extensionError = validateAuthoredProviderExtensions({
      appRoot,
      serviceName: name,
      providers: service.providers,
    });
    if (extensionError !== undefined) return yield* extensionError;
    const mounts = compileAuthoredMounts(
      { ...input.mountContext, serviceName: name },
      resolution.normalizedConfig,
      service.storage,
    );
    if (mounts instanceof LandofileValidationError) return yield* Effect.fail(mounts);
    const composition = yield* applyPreparedService({
      prepared,
      endpointContributions,
      applicationConfigs,
      authoredMounts: mounts.mounts,
      ...(service.extraArgs?.length
        ? { launcherFeatures: new Set(resolution.features.map((feature) => feature.id)) }
        : {}),
    }).pipe(
      mapFailures((error) =>
        servicePlanError({
          appRoot,
          serviceName: name,
          cause: error.cause instanceof LandofileValidationError ? error.cause : error,
        }),
      ),
    );
    const extraArgsProcess = yield* appendExtraArgs({
      location: { name, file: input.landofilePath ?? appRoot },
      config: service,
      type: serviceType,
      process: composition.plan,
      launcher: composition.extraArgsLauncher,
    });
    const processPlan = {
      ...composition.plan,
      ...(extraArgsProcess === undefined ? {} : { command: extraArgsProcess.command }),
      mounts: withPhpConfigIdentity(composition.plan.mounts, configSourceInputs, appRoot),
    };
    const dataVersionProcess = dataVersionProcessWithExtraArgs(
      composition.dataVersionProcess,
      composition.plan,
      extraArgsProcess,
    );
    const authoredServicePlanWithoutLabels = applyAuthoredDependencies(
      yield* applyAuthoredSqlite(applyAuthoredHealthcheck(processPlan, service), service, appRoot),
      service,
    );
    const mergedServicePlan = mergeComposeKnobs(
      mergeComposeExtension(authoredServicePlanWithoutLabels, service),
      service,
    );
    const source = mergedServicePlan.artifact;
    const family = resolution.connection?.family;
    const catalogRefs =
      resolvedArtifactTag === undefined ? Object.values(serviceType.artifacts ?? {}) : [resolvedArtifactTag];
    const catalog =
      source?.kind === "ref" &&
      family !== undefined &&
      (serviceType.id === family ||
        (resolvedArtifactTag !== undefined && serviceType.id.split(":", 1)[0] === family)) &&
      catalogRefs.some(
        (ref) =>
          sameImageReference(ref, source.ref) &&
          (service.image === undefined || sameImageReference(ref, service.image)),
      ) &&
      service.command === undefined &&
      service.entrypoint === undefined &&
      service.configFiles === undefined &&
      service.build === undefined &&
      extraArgsProcess === undefined &&
      !service.storage?.length &&
      !Object.keys(service.environment ?? {}).some((key) =>
        /^(?:PGDATA|POSTGRES_(?:HOST_AUTH_METHOD|INITDB_ARGS)|(?:MYSQL|MARIADB)_(?:ALLOW_EMPTY|RANDOM_ROOT|.*_FILE)|MONGO_INITDB_.*_FILE)$/u.test(
          key,
        ),
      );
    const authoredServicePlan = catalog
      ? {
          ...mergedServicePlan,
          extensions: { ...mergedServicePlan.extensions, [catalogDatabaseKey]: source.ref },
        }
      : mergedServicePlan;
    const dotenv =
      service.dotenv === undefined
        ? undefined
        : yield* resolveServiceDotenv({
            landofilePath: input.landofilePath ?? appRoot,
            name,
            config: service.dotenv,
          });
    const secretFiles = compileSecretFiles(
      { appRoot, serviceName: name },
      input.landofile.secrets,
      service.secrets,
    );
    if (secretFiles instanceof LandofileValidationError) return yield* secretFiles;
    const build = service.build;
    const buildSecrets = compileBuildSecrets({ appRoot, serviceName: name }, input.landofile.secrets, build);
    if (buildSecrets instanceof LandofileValidationError) return yield* buildSecrets;
    const sourceConflict = authoredSourceConflict({
      file: input.landofilePath ?? appRoot,
      serviceName: name,
      artifact: build?.artifact,
    });
    if (sourceConflict !== undefined) return yield* sourceConflict;
    const composeArtifact =
      build !== undefined && isComposeBuild(build) ? composeBuildToArtifact(build, appRoot) : undefined;
    const authoredArtifact =
      composeArtifact ??
      (service.image === undefined ? undefined : { kind: "ref" as const, ref: service.image });
    const artifactScripts = normalizeBuildScripts(build?.artifact);
    const appScripts = normalizeBuildScripts(build?.app);
    const prepareScripts = normalizeBuildScripts(build?.prepare);
    const servicePlan: PreFinalizationServicePlan =
      artifactScripts.length === 0 && appScripts.length === 0
        ? authoredServicePlan
        : {
            ...authoredServicePlan,
            extensions: {
              ...authoredServicePlan.extensions,
              [SERVICE_FEATURES_EXTENSION_KEY]: {
                ...serviceFeatureExtension(authoredServicePlan.extensions),
                buildSteps: [
                  ...serviceFeatureBuildSteps(authoredServicePlan.extensions),
                  ...artifactScripts.map((script, index) => ({
                    id: `${AUTHORED_BUILD_STEP_PREFIX}artifact:${index + 1}`,
                    phase: "build" as const,
                    command: ["sh", "-c", script.run],
                    ...(script.user === undefined ? {} : { user: script.user }),
                    ...(script.sources === undefined
                      ? {}
                      : { acquisitions: authoredGitAcquisitions(script.sources, index + 1) }),
                  })),
                  ...appScripts.map((script, index) => ({
                    id: `${AUTHORED_BUILD_STEP_PREFIX}app:${index + 1}`,
                    phase: "app" as const,
                    command: { command: ["sh", "-c", script.run] },
                    ...(script.user === undefined ? {} : { user: script.user }),
                  })),
                ],
              },
            },
          };
    // App-feature drafts carry original declarations, not synthesized publications.
    const draft = toAppFeatureDraft({
      name,
      servicePlan: { ...servicePlan, endpoints: composition.endpointContributions },
      serviceResolution: resolution,
      featureIds: composition.featureIds,
      primary: prepared.facts.base.primary,
    });
    if (draft instanceof ServiceFeatureError)
      return yield* servicePlanError({ appRoot, serviceName: name, cause: draft });
    const buildConfigSources = configSourceInputs.filter(({ key }) => key !== "php");
    plannedServiceDrafts.push({
      name,
      ...(extraArgsProcess === undefined ? {} : { extraArgsProcess }),
      ...(dataVersionProcess === undefined ? {} : { dataVersionProcess }),
      // Recorded before composition is finalized: the author's command, not a
      // catalog default, and not whatever a feature writes afterwards.
      ...(service.command === undefined
        ? {}
        : { authoredCommand: { runsAs: "command", argv: resolution.normalizedConfig.command } }),
      dependencyEnvironments: composition.dependencyEnvironments,
      ...(prepareScripts.length === 0 ? {} : { buildPrepare: prepareScripts }),
      ...(composition.routeHostnameEnv.length === 0
        ? {}
        : { routeHostnameEnv: composition.routeHostnameEnv }),
      authoredStorage: service.storage,
      hostnames: service.hostnames ?? [],
      authoredArtifact,
      pullPolicy: servicePullPolicy(service),
      authored,
      homeIntent: serviceHomeIntent({
        service: {
          ...service,
          ...(resolution.normalizedConfig.home === undefined
            ? {}
            : { home: resolution.normalizedConfig.home }),
        },
        serviceTypeId: serviceType.id,
        identity: serviceType.identity,
        pinnedArtifactTag: resolvedArtifactTag,
      }),
      draft: { ...draft, launcherProjectUser: composition.launcherProjectUser },
      logSources,
      plannedPort,
      keyValueEndpoint: resolution.keyValueEndpoint,
      ...(dotenv === undefined ? {} : { dotenv }),
      ...(secretFiles.length === 0 ? {} : { secretFiles }),
      ...(buildSecrets.length === 0 ? {} : { buildSecrets }),
      routes,
      extensions:
        buildConfigSources.length === 0
          ? servicePlan.extensions
          : {
              ...servicePlan.extensions,
              [SERVICE_FEATURES_EXTENSION_KEY]: {
                ...serviceFeatureExtension(servicePlan.extensions),
                configSources: [...buildConfigSources].sort((left, right) =>
                  left.key.localeCompare(right.key),
                ),
              },
            },
    });
  }
  return plannedServiceDrafts;
});
