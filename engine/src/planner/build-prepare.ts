import {
  environmentSettings,
  environmentSettingsExtension,
} from "@lando/container-runtime/create-fingerprint";
import {
  ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY,
  environmentPathEntries,
} from "@lando/container-runtime/environment-path-entries";
import { PROJECT_USER_MAPPING_EXTENSION_KEY } from "@lando/container-runtime/project-user-realization";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  BUILD_PREPARE_EXTENSION_KEY,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  type BuildPrepareStamp,
  CLONED_SERVICE_PROVENANCE_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  DependencyEnvironmentJob,
  type ProviderCapabilities,
  ServiceName,
  type ServicePlan,
  type ServiceProcessUser,
  fileSyncOwner,
  landoServiceContainerName,
  serviceAppMount,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect, Predicate, Schema } from "effect";
import { selectCommandIdentity } from "../services/execution-identity.ts";
import { plannedDnsNameClaims } from "./dns-name-validation.ts";
import {
  SERVICE_FEATURES_EXTENSION_KEY,
  serviceFeatureBuildSteps,
  serviceFeatureExtension,
} from "./extensions.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

// Each step gets its own shell, as a `build.app` step does, and the first failure ends the job.
const PREPARE_SCRIPT = 'for step do sh -c "$step" || exit; done';

/** The service a generated prepare job prepares, or `undefined` for any other service. */
export const buildPrepareJobConsumer = (service: Pick<ServicePlan, "extensions"> | undefined) => {
  const job = service?.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY];
  return Schema.is(BuildPrepareJob)(job) ? job.consumer : undefined;
};

/** Marks a scratch or global service whose `build.prepare` steps Lando does not run. */
export const BUILD_PREPARE_NOT_RUN_EXTENSION_KEY = "@lando/core/build-prepare-not-run";

/**
 * Lowers each service's `build.prepare` steps to a generated job: the service's
 * own image, mounts, environment and user mapping, with the steps as its command.
 * The service waits for the job to exit 0. Scratch and global apps get no job,
 * only a marker their starts warn about.
 */
export const createBuildPrepareJobs = Effect.fn("AppPlanner.buildPrepareJobs")(function* (
  input: {
    readonly appRoot: string;
    readonly appSlug: string;
    readonly nativeSlug?: string;
    readonly appKind?: "user" | "scratch" | "global";
    readonly providerCapabilities: ProviderCapabilities;
    readonly plannedServiceDrafts: readonly PlannedServiceDraft[];
  },
  consumers: ReadonlyMap<string, ServicePlan>,
  environmentServices: ReadonlyMap<string, ServicePlan>,
): Effect.fn.Return<ReadonlyMap<string, ServicePlan>, LandofileValidationError> {
  const services = new Map([...consumers, ...environmentServices]);
  const updated = new Map<string, ServicePlan>();
  if ((input.appKind ?? "user") !== "user") {
    for (const entry of input.plannedServiceDrafts) {
      const consumer = services.get(entry.name);
      if ((entry.buildPrepare ?? []).length === 0 || consumer === undefined) continue;
      updated.set(entry.name, {
        ...consumer,
        extensions: { ...consumer.extensions, [BUILD_PREPARE_NOT_RUN_EXTENSION_KEY]: true },
      });
    }
    return updated;
  }
  const refuse = (path: ReadonlyArray<string>, message: string, remediation: string) =>
    new LandofileValidationError({
      file: input.appRoot,
      message,
      remediation,
      issues: [{ ...validationIssue(["services", ...path], message), suggestion: remediation }],
    });
  const slug = input.nativeSlug ?? input.appSlug;
  const claimed = new Map(
    plannedDnsNameClaims(input.plannedServiceDrafts, input.appSlug).map((claim) => [
      claim.name.toLowerCase(),
      claim.service,
    ]),
  );
  for (const name of services.keys()) {
    claimed.set(name.toLowerCase(), name);
    claimed.set(landoServiceContainerName(slug, name).toLowerCase(), name);
  }
  for (const entry of input.plannedServiceDrafts) {
    const steps = entry.buildPrepare ?? [];
    const consumer = services.get(entry.name);
    if (steps.length === 0 || consumer === undefined) continue;
    const identities = steps.map((step) => selectCommandIdentity({ stepUser: step.user, service: consumer }));
    const users = new Set(identities.map((identity) => identity.user ?? consumer.user ?? ""));
    if (users.size > 1) {
      return yield* refuse(
        [entry.name, "build", "prepare"],
        `Service ${entry.name} runs build.prepare steps as different users, but they run in one job container.`,
        `Give every services.${entry.name}.build.prepare step the same user, or move root setup to services.${entry.name}.build.artifact.`,
      );
    }
    const identity = identities[0] ?? { environment: {} };
    const user = identity.user ?? consumer.user;
    const stepChoseUser = steps.some((step) => step.user !== undefined && step.user.length > 0);
    const processUser: ServiceProcessUser =
      user === undefined || user.length === 0
        ? { source: "image" }
        : !stepChoseUser && identity.user !== undefined
          ? { source: "project-user", user }
          : { source: "user", user };
    const command = ["sh", "-c", PREPARE_SCRIPT, "lando-prepare", ...steps.map((step) => step.run)];
    const name = ServiceName.make(`${entry.name}-prepare`);
    const claims = [name, `${name}.${input.appSlug}.internal`, landoServiceContainerName(slug, name)];
    for (const value of claims) {
      const previous = claimed.get(value.toLowerCase());
      if (previous !== undefined)
        return yield* refuse(
          [previous],
          `The build.prepare job ${name} for service ${entry.name} conflicts with service ${previous} at ${value}.`,
          "Rename the conflicting service, hostname or network alias.",
        );
    }
    for (const value of claims) claimed.set(value.toLowerCase(), entry.name);
    const digest = sha256Hex(
      canonicalJson({ command, user: user ?? null, environment: identity.environment }),
    );
    const workingDirectory = consumer.workingDirectory ?? serviceAppMount(consumer)?.target;
    const compose = Predicate.isObject(consumer.extensions.compose) ? consumer.extensions.compose : {};
    const features = serviceFeatureExtension(consumer.extensions);
    const mapping = consumer.extensions[PROJECT_USER_MAPPING_EXTENSION_KEY];
    const pathEntries = environmentPathEntries(consumer);
    const job: ServicePlan = {
      name,
      type: consumer.type,
      provider: consumer.provider,
      environment: { ...consumer.environment, ...identity.environment },
      ...(consumer.artifact === undefined ? {} : { artifact: consumer.artifact }),
      ...(consumer.pullPolicy === undefined ? {} : { pullPolicy: consumer.pullPolicy }),
      entrypoint: [],
      command,
      ...(user === undefined ? {} : { user }),
      processUser,
      init: true,
      ...(consumer.projectUser === undefined ? {} : { projectUser: consumer.projectUser }),
      ...(workingDirectory === undefined ? {} : { workingDirectory }),
      ...(consumer.dotenv === undefined ? {} : { dotenv: consumer.dotenv }),
      ...(consumer.secretFiles === undefined ? {} : { secretFiles: consumer.secretFiles }),
      ...(consumer.buildSecrets === undefined ? {} : { buildSecrets: consumer.buildSecrets }),
      // An accelerated bind shares the service's own sync volume and session, so the
      // job writes the files the service will see and its writes sync to the host.
      mounts: consumer.mounts.map((mount) =>
        mount.type === "bind" && mount.realization === "accelerated"
          ? { ...mount, syncOwner: fileSyncOwner(entry.name, mount) }
          : mount,
      ),
      endpoints: [],
      routes: [],
      // Only the generated jobs that fill the service's dependency environments: a
      // prepare step may use those trees, and never waits on another service.
      dependsOn: consumer.dependsOn.filter((edge) =>
        Schema.is(DependencyEnvironmentJob)(
          services.get(String(edge.service))?.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY],
        ),
      ),
      hostAliases: consumer.hostAliases,
      metadata: consumer.metadata,
      healthcheck: { kind: "none", intervalSeconds: 10, timeoutSeconds: 5, retries: 5 },
      provenance: {
        [CLONED_SERVICE_PROVENANCE_KEY]: { feature: BUILD_PREPARE_JOB_EXTENSION_KEY, from: entry.name },
      },
      extensions: {
        compose: {
          ...(input.providerCapabilities.composeKnobs?.supported?.includes("restart")
            ? { restart: "no" }
            : {}),
          ...(compose.platform === undefined ? {} : { platform: compose.platform }),
        },
        // Feature ids let session overlays (SSH agent, host proxy) reach the job as they
        // reach the service. The image steps are the service's own, unchanged: the build
        // orchestrator gives the job the service's built image instead of building one.
        [SERVICE_FEATURES_EXTENSION_KEY]: {
          ...(Array.isArray(features?.featureIds) ? { featureIds: features.featureIds } : {}),
          buildSteps: serviceFeatureBuildSteps(consumer.extensions).filter((step) => step.phase !== "app"),
        },
        ...(mapping === undefined ? {} : { [PROJECT_USER_MAPPING_EXTENSION_KEY]: mapping }),
        ...(pathEntries === undefined ? {} : { [ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY]: pathEntries }),
        ...environmentSettingsExtension(environmentSettings(consumer)),
        [BUILD_PREPARE_JOB_EXTENSION_KEY]: {
          consumer: entry.name,
          digest,
        } satisfies typeof BuildPrepareJob.Type,
      },
    };
    updated.set(name, job);
    updated.set(entry.name, {
      ...consumer,
      dependsOn: [
        ...consumer.dependsOn,
        { service: name, condition: "service_completed_successfully", required: true },
      ],
      extensions: {
        ...consumer.extensions,
        [BUILD_PREPARE_EXTENSION_KEY]: { job: name, digest } satisfies typeof BuildPrepareStamp.Type,
      },
    });
  }
  return updated;
});
