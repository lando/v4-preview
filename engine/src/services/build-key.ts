import { relative } from "node:path";
import { buildContextContentDigest } from "@lando/container-runtime/image-build";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { ArtifactBuildError, causeMessage } from "@lando/sdk/errors";
import type { AppPlanBase, Environment, ServicePlan } from "@lando/sdk/schema";
import { type RuntimeProviderShape, ServiceBuildAcquisition } from "@lando/sdk/services";
import { Effect, Predicate, Schema } from "effect";

import { compareFingerprintText } from "../cache/canonical.ts";
import { inspectBuildInputs } from "../planner/build-inputs.ts";
import { planProjectIdentity, scratchProjectRoot } from "../scratch-app/identity.ts";
import { CORE_VERSION } from "../version.ts";

interface StableBuildInput {
  readonly landoVersion: string;
  readonly provider: {
    readonly id: string;
    readonly version: string;
    readonly platform: string;
  };
  readonly service: {
    readonly name: string;
    readonly type: string;
    readonly artifact: unknown;
    readonly user: string | undefined;
    readonly buildSteps: ReadonlyArray<unknown>;
    readonly configSources: ReadonlyArray<unknown>;
    readonly buildSecrets?: ReadonlyArray<unknown>;
  };
}

interface AppBuildKeyInput {
  readonly command: unknown;
  readonly service: ServicePlan;
  readonly stepId: string;
  readonly user?: string;
}

const stableHash = (value: unknown): string => sha256Hex(canonicalJson(value));

const stableStringRecord = (
  record: Readonly<Record<string, unknown>>,
): ReadonlyArray<readonly [string, unknown]> =>
  Object.entries(record)
    .sort(([left], [right]) => compareFingerprintText(left, right))
    .map(([key, value]) => [key, value] as const);

const isGeneratedLandoEnv = (key: string): boolean => key === "LANDO" || key.startsWith("LANDO_");

const PROXY_ENV_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy", "node_use_env_proxy"]);

const isProxyEnv = (key: string): boolean => PROXY_ENV_KEYS.has(key.toLowerCase());

const providerEnvironment = (environment: Environment): ReadonlyArray<readonly [string, unknown]> => {
  const declared = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !isGeneratedLandoEnv(key) && !isProxyEnv(key)),
  );
  return stableStringRecord(declared);
};

const artifactBuildInput = (
  artifact: ServicePlan["artifact"],
  contentDigest: string | undefined,
): unknown => {
  if (artifact?.kind === "ref") return { kind: artifact.kind, ref: artifact.ref, digest: artifact.digest };
  if (artifact?.kind !== "build") return artifact;
  return {
    kind: artifact.kind,
    spec: artifact.spec,
    specInline: artifact.specInline,
    args: artifact.args === undefined ? undefined : stableStringRecord(artifact.args),
    target: artifact.target,
    contentDigest,
  };
};

/** What the build key records of a provider. */
export type BuildKeyProvider = Pick<RuntimeProviderShape, "id" | "version" | "platform">;

const stableArtifactBuildInput = (service: ServicePlan, provider: Pick<RuntimeProviderShape, "id">) => {
  const artifact = service.artifact;
  if (artifact?.kind !== "build") {
    return Effect.succeed(artifactBuildInput(artifact, undefined));
  }
  const unreadable = Effect.fnUntraced(function* (cause: unknown) {
    const issue = yield* inspectBuildInputs({ ...artifact, name: service.name }).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    return yield* new ArtifactBuildError({
      providerId: provider.id,
      service: service.name,
      operation: "buildKeyForService",
      message:
        issue?.message ??
        `Unable to read the build folder for service ${service.name}, ${artifact.context}: ${causeMessage(cause)}.`,
      cause,
      remediation:
        issue?.suggestion ??
        "Make every file in the folder readable for your user, or list the ones you don't need in its .dockerignore.",
    });
  });
  return Effect.tryPromise({
    try: () => buildContextContentDigest(artifact.context),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch(unreadable),
    Effect.map((contentDigest) => artifactBuildInput(artifact, contentDigest)),
  );
};

const mountBuildInput = (mount: ServicePlan["mounts"][number]): unknown => ({
  type: mount.type,
  target: mount.target,
  readOnly: mount.readOnly,
  ...(mount.type === "bind"
    ? {
        realization: mount.realization,
        ...(mount.role === "app" ? { excludes: mount.excludes, includes: mount.includes } : {}),
      }
    : {}),
});

export const appBuildKeyForStep = (input: AppBuildKeyInput): string =>
  stableHash({
    landoVersion: CORE_VERSION,
    stepId: input.stepId,
    command: input.command,
    user: typeof input.user === "string" ? input.user : undefined,
    service: {
      name: String(input.service.name),
      artifact: artifactBuildInput(input.service.artifact, undefined),
      environment: providerEnvironment(input.service.environment),
      mounts: input.service.mounts.filter((mount) => mount.type === "bind").map(mountBuildInput),
    },
  });

export const buildStepsFor = (service: ServicePlan): ReadonlyArray<unknown> => {
  const extension = service.extensions["@lando/core/service-features"];
  if (!Predicate.isObject(extension)) return [];
  const buildSteps = extension.buildSteps;
  return Array.isArray(buildSteps) ? [...buildSteps] : [];
};

const FULL_COMMIT = /^[a-f\d]{40}$/iu;

// A file is identified by its bytes: its URL is a location, so a mirror change never rebuilds. A git
// source pinned to a full commit is identified by that commit alone; a tag, branch, or default branch
// names no content, so its URL and ref name enter the key and the tree is resolved again on a rebuild.
const acquisitionInput = (value: unknown): unknown => {
  if (!Schema.is(ServiceBuildAcquisition)(value)) return undefined;
  switch (value.kind) {
    case "npm":
      return {
        kind: value.kind,
        name: value.name,
        version: value.version,
        contextName: value.contextName,
        destination: value.destination,
        integrity:
          value.integrity === undefined
            ? undefined
            : { algorithm: value.integrity.algorithm, hex: value.integrity.hex, file: value.integrity.file },
      };
    case "file":
      return {
        kind: value.kind,
        sha256: value.sha256,
        contextName: value.contextName,
        path: value.path,
        executable: value.executable,
      };
    case "git":
      return {
        kind: value.kind,
        ...(value.ref !== undefined && FULL_COMMIT.test(value.ref)
          ? { commit: value.ref.toLowerCase() }
          : { url: value.url, ref: value.ref ?? "HEAD" }),
        contextName: value.contextName,
        destination: value.destination,
      };
    default: {
      const exhaustive: never = value;
      return exhaustive;
    }
  }
};

const artifactBuildStepInput = (step: unknown): unknown => {
  if (!Predicate.isObject(step)) return step;
  return {
    id: step.id,
    phase: step.phase,
    command: step.command,
    user: typeof step.user === "string" ? step.user : undefined,
    dependsOn: step.dependsOn,
    buildKeyInputs: step.buildKeyInputs,
    laterStepEnvironment: Predicate.isObject(step.laterStepEnvironment)
      ? stableStringRecord({ ...step.laterStepEnvironment })
      : undefined,
    acquisitions: Array.isArray(step.acquisitions) ? step.acquisitions.map(acquisitionInput) : undefined,
    caFiles: Array.isArray(step.caFiles)
      ? step.caFiles
          .map((descriptor) =>
            Predicate.isObject(descriptor)
              ? {
                  digest: typeof descriptor.digest === "string" ? descriptor.digest : undefined,
                  archiveName:
                    typeof descriptor.archiveName === "string" ? descriptor.archiveName : undefined,
                }
              : undefined,
          )
          .sort((left, right) => compareFingerprintText(stableHash(left), stableHash(right)))
      : undefined,
  };
};

export const artifactBuildStepsFor = (service: ServicePlan): ReadonlyArray<unknown> =>
  buildStepsFor(service)
    .filter((step) => !Predicate.isObject(step) || step.phase !== "app")
    .map(artifactBuildStepInput);

const configSourcesFor = (service: ServicePlan): ReadonlyArray<unknown> => {
  const extension = service.extensions["@lando/core/service-features"];
  if (!Predicate.isObject(extension) || !Array.isArray(extension.configSources)) return [];
  return extension.configSources
    .filter(Predicate.isObject)
    .sort((left, right) => compareFingerprintText(String(left.key), String(right.key)))
    .map((source) => ({
      key: source.key,
      digest: typeof source.digest === "string" ? source.digest : undefined,
    }));
};

interface BuildApp {
  readonly identity: string;
  readonly root: string;
}

/** The app whose Landofile a build uses: for a scratch app, the project it runs, not its scratch id. */
export const buildAppFor = (plan: AppPlanBase): BuildApp => ({
  identity: planProjectIdentity(plan),
  root: scratchProjectRoot(plan),
});

/**
 * Where each secret comes from, never its value: a rotated value does not rebuild the image. A file
 * given relative to the app is named by the app's name and that path, so a copy of the app elsewhere
 * shares the image and another app with a file at the same path does not. An app named only by
 * its folder is known by its root, so only its forks share its image.
 */
const buildSecretInput = (
  { source, ...grant }: NonNullable<ServicePlan["buildSecrets"]>[number],
  app: BuildApp | undefined,
): unknown => ({
  ...grant,
  source:
    source.kind === "file" && source.relativeTo === "app" && app !== undefined
      ? { ...source, app: app.identity, path: relative(app.root, source.path) }
      : source,
});

// Only what reaches the provider build is hashed here. Environment, command, entrypoint, working
// directory, and mounts are applied when the container is created, so two apps that differ only there
// share one image.
const serviceBuildInput = (
  service: ServicePlan,
  artifact: unknown,
  app: BuildApp | undefined,
): StableBuildInput["service"] => ({
  name: String(service.name),
  type: service.type,
  artifact,
  user: service.user,
  buildSteps: artifactBuildStepsFor(service),
  configSources: configSourcesFor(service),
  ...(service.buildSecrets === undefined
    ? {}
    : { buildSecrets: service.buildSecrets.map((secret) => buildSecretInput(secret, app)) }),
});

const stableBuildInput = (
  provider: BuildKeyProvider,
  service: ServicePlan,
  app: BuildApp | undefined,
): Effect.Effect<StableBuildInput, ArtifactBuildError> =>
  stableArtifactBuildInput(service, provider).pipe(
    Effect.map((artifact) => ({
      landoVersion: CORE_VERSION,
      provider: { id: provider.id, version: provider.version, platform: provider.platform },
      service: serviceBuildInput(service, artifact, app),
    })),
  );

/** Whether two services of one app differ in nothing but their name for the artifact build. */
export const sameArtifactBuild = (left: ServicePlan, right: ServicePlan): boolean => {
  const inputs = ({ name: _name, ...service }: ServicePlan) =>
    stableHash(serviceBuildInput({ ...service, name: left.name }, service.artifact, undefined));
  return left.pullPolicy === right.pullPolicy && inputs(left) === inputs(right);
};

export const buildKeyForService = (
  provider: BuildKeyProvider,
  service: ServicePlan,
  app?: BuildApp,
): Effect.Effect<string, ArtifactBuildError> =>
  stableBuildInput(provider, service, app).pipe(Effect.map(stableHash));
