import { posix, relative, sep } from "node:path";
import {
  environmentSettings,
  environmentSettingsExtension,
} from "@lando/container-runtime/create-fingerprint";
import { PROJECT_USER_MAPPING_EXTENSION_KEY } from "@lando/container-runtime/project-user-realization";
import { targetCovers } from "@lando/container-runtime/secret-file-targets";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  CLONED_SERVICE_PROVENANCE_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  type DependencyEnvironmentIntent,
  DependencyEnvironmentJob,
  type EnvironmentValue,
  PortablePath,
  type ProviderCapabilities,
  type SecretFileSource,
  ServiceName,
  type ServicePlan,
  type ValidationIssuePath,
  type VolumeMountPlan,
  landoCacheStoreName,
  landoDependencyEnvironmentStoreName,
  landoServiceContainerName,
  orderMounts,
  serviceAppMount,
  validationIssue,
} from "@lando/sdk/schema";
import { Predicate, Schema } from "effect";
import {
  type AuthoredSecretFile,
  coveredSecretFileError,
  plannedSecretFiles,
} from "./authored-secret-files.ts";
import { buildPrepareJobConsumer } from "./build-prepare.ts";
import { derivedServiceSource } from "./derived-source.ts";
import { dnsNameClaims } from "./dns-name-validation.ts";
import { SERVICE_FEATURES_EXTENSION_KEY, serviceFeatureBuildSteps } from "./extensions.ts";
import { routeHostnameEnvKeys } from "./route-hostname-env.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

type Store = {
  readonly name: string;
  readonly kind: "data" | "cache";
  readonly scope: "app" | "global";
  readonly key?: string;
};
type Group = {
  readonly key: string;
  readonly digest: string;
  readonly intent: DependencyEnvironmentIntent;
  readonly owner: string;
  readonly mount: VolumeMountPlan;
  readonly members: Set<string>;
};

const volume = (store: string, target: string): VolumeMountPlan => ({
  type: "volume",
  store,
  target: PortablePath.make(target),
  origin: "service",
  readOnly: false,
});
const compose = (service: ServicePlan) =>
  Predicate.isObject(service.extensions.compose) ? service.extensions.compose : {};

/** How a file is written in the Landofile does not matter, only which file it is. */
const sameSecret = (left: SecretFileSource, right: SecretFileSource) =>
  left.kind === "file" && right.kind === "file"
    ? left.path === right.path
    : Bun.deepEquals(left, right, true);

export const createDependencyEnvironments = (input: {
  readonly appRoot: string;
  readonly appSlug: string;
  readonly nativeSlug?: string;
  readonly dataSlug?: string;
  readonly appKind?: "user" | "scratch" | "global";
  readonly providerCapabilities: ProviderCapabilities;
  readonly plannedServiceDrafts: readonly PlannedServiceDraft[];
}) => {
  const groups = new Map<string, Group>();
  const consumers = new Map<string, ServicePlan>();
  const stores = new Map<string, Store>();
  const conflict = (path: ValidationIssuePath, message: string, remediation: string) =>
    new LandofileValidationError({
      file: input.appRoot,
      message,
      remediation,
      issues: [{ ...validationIssue(path, message), suggestion: remediation }],
    });

  const prepare = (
    service: ServicePlan,
    entry: PlannedServiceDraft,
  ): ServicePlan | LandofileValidationError => {
    const app = serviceAppMount(service);
    if (app === undefined || (input.appKind ?? "user") !== "user") return service;
    const source = relative(input.appRoot, app.source).split(sep).join("/");
    if (source === ".." || source.startsWith("../")) return service;
    const owner =
      service.projectUser === undefined
        ? (service.user ?? "root")
        : `${service.projectUser.uid}:${service.projectUser.gid}`;
    const mounts = [...service.mounts];
    const environment = { ...service.environment };
    for (const intent of entry.dependencyEnvironments ?? []) {
      const target = posix.normalize(intent.target);
      if (target !== intent.target || !target.startsWith(`${app.target === "/" ? "" : app.target}/`)) {
        return conflict(
          ["services", service.name],
          `Invalid dependency environment target ${intent.target}.`,
          "Declare a canonical target below the app mount.",
        );
      }
      if (mounts.some((mount) => mount.target === target && mount.origin === "authored")) continue;
      if (mounts.some((mount) => mount.target === target)) {
        return conflict(
          ["services", service.name],
          `Another feature already mounts ${target}.`,
          "Choose a distinct target for the dependency environment.",
        );
      }
      const artifact = {
        base: service.artifact,
        steps: entry.draft.buildSteps
          .filter((step) => step.phase === "build")
          .map((step) => ({ ...step, user: step.user ?? service.user ?? "root" })),
        ...(entry.buildSecrets === undefined ? {} : { buildSecrets: entry.buildSecrets }),
      };
      const key = canonicalJson({
        kind: intent.kind,
        identity: intent.identity,
        target,
        source,
        owner,
        platform: compose(service).platform ?? null,
        artifact: sha256Hex(canonicalJson(artifact)),
        mapping:
          service.projectUser === undefined
            ? null
            : (service.extensions[PROJECT_USER_MAPPING_EXTENSION_KEY] ?? "keep-id"),
      });
      const digest = sha256Hex(key);
      const name = landoDependencyEnvironmentStoreName(input.dataSlug ?? input.appSlug, intent.kind, digest);
      const existing = groups.get(name);
      if (existing !== undefined && existing.key !== key) {
        return conflict(
          ["services", service.name],
          `Dependency environments collide at store ${name}.`,
          "Change the dependency environment kind or identity.",
        );
      }
      const mount = existing?.mount ?? volume(name, target);
      const group = existing ?? { key, digest, intent, owner, mount, members: new Set<string>() };
      group.members.add(service.name);
      groups.set(name, group);
      stores.set(name, { name, scope: "app", kind: "data", key: digest });
      mounts.push(mount);
      for (const [variable, value] of Object.entries(intent.activation ?? {})) {
        environment[variable] ??= value;
      }
    }
    return { ...service, environment, mounts: orderMounts(mounts) };
  };

  const finish = () => {
    const updated = new Map<string, ServicePlan>();
    const claimed = new Map(
      dnsNameClaims({
        services: Object.fromEntries(
          input.plannedServiceDrafts.map((entry) => [entry.name, entry.draft.normalizedConfig]),
        ),
        appSlug: input.appSlug,
      }).map((claim) => [claim.name.toLowerCase(), claim.service]),
    );
    for (const name of consumers.keys())
      claimed.set(landoServiceContainerName(input.nativeSlug ?? input.appSlug, name).toLowerCase(), name);
    const counts = new Map<string, number>();
    for (const { intent } of groups.values()) counts.set(intent.kind, (counts.get(intent.kind) ?? 0) + 1);
    for (const group of groups.values()) {
      const { intent, digest, owner, mount } = group;
      const names = [...group.members].sort();
      // Naming a worker first must not move the shared job away from its source.
      const first = names.find((name) => {
        const service = consumers.get(name);
        return service !== undefined && derivedServiceSource(service) === undefined;
      });
      if (first === undefined) continue;
      const others = names.filter((name) => name !== first);
      const representative = consumers.get(first);
      if (representative === undefined) continue;
      const app = serviceAppMount(representative);
      if (app === undefined) continue;
      const name = ServiceName.make(
        `${intent.kind}-env${counts.get(intent.kind) === 1 ? "" : `-${digest.slice(0, 8)}`}`,
      );
      const claims = [
        name,
        `${name}.${input.appSlug}.internal`,
        landoServiceContainerName(input.nativeSlug ?? input.appSlug, name),
      ];
      for (const value of claims) {
        const previous = claimed.get(value.toLowerCase());
        if (previous !== undefined)
          return conflict(
            ["services", previous],
            `Dependency environment job ${name} conflicts with service ${previous} at ${value}.`,
            "Rename the conflicting service, hostname or network alias.",
          );
      }
      for (const value of claims) claimed.set(value.toLowerCase(), first);
      const { excludes: _excludes, includes: _includes, mountKey: _mountKey, ...bind } = app;
      const jobMounts = [{ ...bind, realization: "passthrough" as const }, mount];
      // A prepare job publishes no route, so a hostname the planner filled for
      // the consumer's own URL would name an address this job never serves.
      // Authored environment values stay.
      const routeHostnameKeys = new Set(routeHostnameEnvKeys(representative.extensions));
      const environment: Record<string, EnvironmentValue> = Object.fromEntries(
        Object.entries(representative.environment).filter(([key]) => !routeHostnameKeys.has(key)),
      );
      if (intent.cache !== undefined) {
        const cache = landoCacheStoreName(intent.cache.name);
        stores.set(cache, { name: cache, scope: "global", kind: "cache" });
        jobMounts.push(volume(cache, intent.cache.target));
        environment[intent.cache.variable] = intent.cache.target;
      }
      const optOut = `mounting ${mount.target} directly or adding ${posix.relative(app.target, mount.target)} to appMount.includes`;
      // The job installs for every service that shares it, so it gets the files of each one. They stay out of
      // the group's key: a secret one service gains must not start a new install. Build secrets are in the
      // key through the artifact, so the first service's are everyone's.
      const draftOf = (service: string) => input.plannedServiceDrafts.find((draft) => draft.name === service);
      const { buildSecrets } = draftOf(first) ?? {};
      const secretFiles: { readonly service: string; readonly file: AuthoredSecretFile }[] = [];
      for (const service of [first, ...others]) {
        const own = draftOf(service)?.secretFiles ?? [];
        const covered = coveredSecretFileError(
          { appRoot: input.appRoot, serviceName: service },
          own,
          jobMounts,
        );
        if (covered !== undefined) return covered;
        for (const file of own) {
          const { target, source } = file.plan;
          const held = secretFiles.find(
            (other) =>
              targetCovers(other.file.plan.target, target) || targetCovers(target, other.file.plan.target),
          );
          if (held === undefined) {
            secretFiles.push({ service, file });
            continue;
          }
          const other = held.file.plan;
          const samePath = targetCovers(other.target, target) && targetCovers(target, other.target);
          if (samePath && sameSecret(other.source, source)) continue;
          const sharing = `Services ${held.service} and ${service} share one dependency install, but`;
          const separate = `or keep one service out of the shared install by ${optOut}.`;
          return samePath
            ? conflict(
                file.path,
                `${sharing} put different secrets at ${target}.`,
                `Give both services the same secret at ${target}, ${separate}`,
              )
            : conflict(
                file.path,
                `${sharing} one puts a secret at ${other.target} and the other at ${target}.`,
                `Give the secrets paths that do not overlap, ${separate}`,
              );
        }
      }
      secretFiles.sort((left, right) => (left.file.plan.target < right.file.plan.target ? -1 : 1));
      const platform = compose(representative).platform;
      const job: ServicePlan = {
        name,
        type: representative.type,
        provider: representative.provider,
        environment,
        ...(representative.artifact === undefined ? {} : { artifact: representative.artifact }),
        ...(representative.pullPolicy === undefined ? {} : { pullPolicy: representative.pullPolicy }),
        entrypoint: [],
        command: [...intent.prepare, owner],
        user: "root",
        processUser: { source: "user", user: "root" },
        init: true,
        ...(representative.projectUser === undefined ||
        representative.extensions[PROJECT_USER_MAPPING_EXTENSION_KEY] === "image-renumber"
          ? {}
          : { projectUser: representative.projectUser }),
        workingDirectory: app.target,
        mounts: orderMounts(jobMounts),
        ...plannedSecretFiles(secretFiles.map(({ file }) => file)),
        ...(buildSecrets === undefined ? {} : { buildSecrets }),
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: representative.metadata,
        healthcheck: { kind: "none", intervalSeconds: 10, timeoutSeconds: 5, retries: 5 },
        provenance: {
          [CLONED_SERVICE_PROVENANCE_KEY]: { feature: DEPENDENCY_ENVIRONMENT_EXTENSION_KEY, from: first },
        },
        extensions: {
          compose: {
            ...(input.providerCapabilities.composeKnobs?.supported?.includes("restart")
              ? { restart: "no" }
              : {}),
            ...(platform === undefined ? {} : { platform }),
          },
          [SERVICE_FEATURES_EXTENSION_KEY]: {
            buildSteps: serviceFeatureBuildSteps(representative.extensions)
              .filter((step) => step.phase === "build")
              .map((step) => ({ ...step, user: step.user ?? representative.user ?? "root" })),
          },
          ...environmentSettingsExtension(environmentSettings(representative)),
          [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: {
            kind: intent.kind,
            consumers: [first, ...others],
            ...(intent.inputs === undefined ? {} : { inputs: intent.inputs }),
          } satisfies typeof DependencyEnvironmentJob.Type,
        },
      };
      updated.set(name, job);
      for (const consumer of names) {
        const plan = updated.get(consumer) ?? consumers.get(consumer);
        if (plan === undefined) continue;
        const nested = plan.mounts.find((candidate) => candidate.target.startsWith(`${mount.target}/`));
        if (nested !== undefined) {
          const entry = input.plannedServiceDrafts.find((draft) => draft.name === consumer);
          const storage = entry?.draft.normalizedConfig.storage?.some((item) =>
            typeof item === "string"
              ? posix.normalize(item) === nested.target
              : posix.normalize(item.target) === nested.target,
          );
          return conflict(
            ["services", consumer, storage ? "storage" : "mounts"],
            `Mount ${nested.target} overlays part of the managed dependency environment at ${mount.target}.`,
            `Remove the nested mount or opt out by ${optOut}.`,
          );
        }
        updated.set(consumer, {
          ...plan,
          dependsOn: [
            ...plan.dependsOn,
            { service: name, condition: "service_completed_successfully", required: true },
          ],
        });
      }
    }
    return updated;
  };
  return { prepare, finish, stores, consumers };
};

export const isGeneratedJob = (service: ServicePlan | undefined) =>
  Schema.is(DependencyEnvironmentJob)(service?.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]) ||
  Schema.is(BuildPrepareJob)(service?.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY]);

/**
 * The selected services plus the generated jobs (environment and prepare) they wait on. A
 * selected prepare job brings its service: the job runs only for that service.
 */
export const withGeneratedJobs = (
  services: Readonly<Record<string, ServicePlan>>,
  selected: readonly string[],
) => {
  const names = new Set(selected);
  for (const service of selected) {
    const consumer = buildPrepareJobConsumer(services[service]);
    if (consumer !== undefined && services[consumer] !== undefined) names.add(consumer);
  }
  for (const service of [...names]) {
    for (const { service: dependency } of services[service]?.dependsOn ?? []) {
      if (isGeneratedJob(services[dependency])) names.add(dependency);
    }
  }
  return [...names];
};

export const isDependencyEnvironmentStore = (
  plan: { readonly services: Readonly<Record<string, ServicePlan>> },
  consumer: ServicePlan,
  volume: { readonly store: string; readonly target: string },
) =>
  consumer.dependsOn.some((edge) => {
    if (edge.condition !== "service_completed_successfully" || !edge.required) return false;
    const job = plan.services[edge.service];
    if (job === undefined) return false;
    const intent = job.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY];
    return (
      Schema.is(DependencyEnvironmentJob)(intent) &&
      intent.consumers.includes(consumer.name) &&
      job.mounts.some(
        (mount) => mount.type === "volume" && mount.store === volume.store && mount.target === volume.target,
      )
    );
  });
