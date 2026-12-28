import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import {
  AGENT_SOCKET_CONTAINER_DIR,
  type AppPlanBase,
  BUILD_PREPARE_EXTENSION_KEY,
  BuildPrepareStamp,
  GPG_AGENT_SOCKET_NAME,
  SSH_AGENT_SOCKET_NAME,
  type ServiceChangeFact,
  type ServicePlan,
  isCoreServiceEnvKey,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { Predicate, Result, Schema } from "effect";
import { processOwnedKnobs, serviceProcessIdentity, serviceProcessIntent } from "./command-supervision.ts";
import { acceleratedMountVolume } from "./container-mounts.ts";
import { defaultContainerSysctls } from "./container-sysctls.ts";
import { containerHealthcheck } from "./create-values.ts";
import type { EngineDialect } from "./dialect.ts";
import {
  AGENT_SESSION_LABEL,
  CREATE_CONFIG_LABEL,
  GPG_AGENT_OVERLAY_LABEL,
  HOST_PROXY_CONTRACT_LABEL,
  HOST_PROXY_MOUNT_TARGETS,
  SSH_AGENT_OVERLAY_LABEL,
  containerIntegrationLabels,
} from "./labels.ts";
import { PARKED_HEALTHCHECK } from "./parking.ts";
import { physicalListenerPorts, physicalPublications } from "./physical-publications.ts";
import { composeKnobIdentity } from "./podman/compose-knobs.ts";
import { fileModeMountIdentity, inlineMountDigest } from "./private-file-mounts.ts";
import { serviceProjectUserMapping } from "./project-user-realization.ts";
import { isRouteText } from "./recorded-route-urls.ts";
import { hasSecretFiles } from "./secret-files.ts";
import { createUser } from "./service-create-lowering.ts";
import { ServiceLoweringError } from "./service-lowering-error.ts";
import { compileServiceProbe } from "./service-probe.ts";

export { CREATE_CONFIG_LABEL };

const CREATE_ARTIFACT_IDENTITY = "@lando/container-runtime/create-artifact";
const SCRATCH_PLAN_EXTENSION_KEY = "@lando/core/scratch";

const scratchHostExecutionRoot = (plan: AppPlanBase): string => {
  const extension = plan.extensions[SCRATCH_PLAN_EXTENSION_KEY];
  if (typeof extension === "object" && extension !== null && "projectRoot" in extension) {
    const projectRoot = extension.projectRoot;
    if (typeof projectRoot === "string" && projectRoot.length > 0) return projectRoot;
  }
  return plan.root;
};

/** The artifact as container identity sees it: provenance metadata never recreates a container. */
const artifactIdentity = (artifact: ServicePlan["artifact"]) => {
  if (artifact?.kind !== "ref" || artifact.origin === undefined) return artifact;
  const { origin: _origin, ...identity } = artifact;
  return identity;
};

const artifactInputIdentity = (service: ServicePlan): string => {
  const features = service.extensions["@lando/core/service-features"];
  const steps =
    typeof features === "object" && features !== null && "buildSteps" in features
      ? features.buildSteps
      : undefined;
  return sha256Hex(
    canonicalJson({
      artifact: artifactIdentity(service.artifact),
      buildSteps: Array.isArray(steps)
        ? steps.filter(
            (step: unknown) =>
              typeof step !== "object" || step === null || !("phase" in step) || step.phase !== "app",
          )
        : [],
    }),
  );
};

const createArtifactIdentity = (service: ServicePlan): string => {
  const identity = artifactInputIdentity(service);
  const retained = service.extensions[CREATE_ARTIFACT_IDENTITY];
  return typeof retained === "object" &&
    retained !== null &&
    "source" in retained &&
    typeof retained.source === "string" &&
    "realized" in retained &&
    retained.realized === identity
    ? retained.source
    : identity;
};

export const retainCreateArtifactIdentity = (source: ServicePlan, realized: ServicePlan): ServicePlan => ({
  ...realized,
  extensions: {
    ...realized.extensions,
    [CREATE_ARTIFACT_IDENTITY]: {
      source: createArtifactIdentity(source),
      realized: artifactInputIdentity(realized),
    },
  },
});

const GPG_KEYRING_TARGET = "/run/lando/gpg-agent-keys";

const agentEnvironment: Readonly<Record<string, string>> = {
  SSH_AUTH_SOCK: `${AGENT_SOCKET_CONTAINER_DIR.ssh}/${SSH_AGENT_SOCKET_NAME}`,
  GNUPGHOME: "/tmp/lando-gnupg",
  LANDO_GPG_AGENT_SOCKET: `${AGENT_SOCKET_CONTAINER_DIR.gpg}/${GPG_AGENT_SOCKET_NAME}`,
  LANDO_GPG_KEYRING: GPG_KEYRING_TARGET,
};

/** Mounts that a start session adds. They never enter the create config while their session is active. */
export const isSessionMountTarget = (target: string): boolean =>
  target === AGENT_SOCKET_CONTAINER_DIR.ssh ||
  target === AGENT_SOCKET_CONTAINER_DIR.gpg ||
  target === GPG_KEYRING_TARGET ||
  HOST_PROXY_MOUNT_TARGETS.has(target);

/** Everything a container is created with that makes it this container and not another. */
const createConfigProjection = (
  plan: AppPlanBase,
  service: ServicePlan,
  labels: Readonly<Record<string, string>>,
) =>
  Result.gen(function* () {
    const process = yield* serviceProcessIntent(service, "prepared");
    const parked = process.entrypoint.source === "parked";
    // Canonical intent, not one dialect's request body, so every provider fingerprints the same knobs.
    // Knobs the process contract owns cannot cause drift through their authored spelling; an
    // unsupervised service keeps the preserved-knob identity it always had.
    const knobs = yield* composeKnobIdentity(service, processOwnedKnobs(process));
    const integrationLabels = containerIntegrationLabels(service.environment, {}, service.extensions);
    const sshAgentActive = integrationLabels[SSH_AGENT_OVERLAY_LABEL] === "true";
    const gpgAgentActive = integrationLabels[GPG_AGENT_OVERLAY_LABEL] === "true";
    const sessionMountTargets = new Set<string>();
    if (sshAgentActive) {
      sessionMountTargets.add(AGENT_SOCKET_CONTAINER_DIR.ssh);
    }
    if (gpgAgentActive) {
      sessionMountTargets.add(AGENT_SOCKET_CONTAINER_DIR.gpg);
      sessionMountTargets.add(GPG_KEYRING_TARGET);
    }
    if (integrationLabels[HOST_PROXY_CONTRACT_LABEL] !== undefined) {
      for (const target of HOST_PROXY_MOUNT_TARGETS) sessionMountTargets.add(target);
    }
    const prepared = service.extensions[BUILD_PREPARE_EXTENSION_KEY];
    const loweredUser = createUser(service);
    // Old labels hashed an explicit user that lost to the numeric renumber (#3826), so
    // the same user string must not match a container created as the host ids.
    const explicitOverNumericRenumber =
      service.processUser.source === "user" &&
      service.projectUser !== undefined &&
      serviceProjectUserMapping(service) === "image-renumber" &&
      /^[0-9]+$/u.test(service.projectUser.name);
    return {
      artifactProvenance: createArtifactIdentity(service),
      artifact: artifactIdentity(service.artifact),
      // Supervision and parking change the create request's entrypoint and stop contract;
      // the inspected image entrypoint and helper digest stay out of identity.
      ...serviceProcessIdentity(process),
      init: service.init,
      // The steps its prepare job ran are part of what this container was started on.
      prepare: Schema.is(BuildPrepareStamp)(prepared) ? prepared.digest : undefined,
      user: loweredUser.source === "plan" ? loweredUser.user : undefined,
      numericImageRenumber: explicitOverNumericRenumber ? true : undefined,
      // The mapping is part of what was created; a plan that gains, loses, or
      // changes it must not be mistaken for the same container.
      projectUser:
        service.projectUser === undefined
          ? undefined
          : {
              name: service.projectUser.name,
              uid: service.projectUser.uid,
              gid: service.projectUser.gid,
              mapping: serviceProjectUserMapping(service),
            },
      workingDirectory: service.workingDirectory,
      // Values a container reads from a project dotenv file change what it runs
      // even though they never enter its environment. The seed is a one-time copy
      // and cannot change a running container, so it stays out.
      dotenv:
        service.dotenv === undefined
          ? undefined
          : { file: service.dotenv.file, values: service.dotenv.values },
      environment: Object.fromEntries(
        Object.entries(service.environment).filter(
          ([key, value]) =>
            key !== "LANDO_HOST_IP" &&
            !(isCoreServiceEnvKey(key) && key.startsWith("LANDO_HOST_PROXY_")) &&
            !(agentEnvironment[key] === value && (key === "SSH_AUTH_SOCK" ? sshAgentActive : gpgAgentActive)),
        ),
      ),
      mounts: yield* Result.all(
        service.mounts
          .filter((mount) => !sessionMountTargets.has(mount.target))
          .map((mount) =>
            Result.gen(function* () {
              const common = { type: mount.type, target: mount.target, readOnly: mount.readOnly };
              switch (mount.type) {
                case "bind": {
                  const fileIdentity = yield* fileModeMountIdentity(service, mount);
                  return {
                    ...common,
                    source:
                      mount.realization === "accelerated"
                        ? yield* acceleratedMountVolume(plan, service, mount)
                        : (fileIdentity?.source ?? mount.source),
                    fileMode: mount.fileMode,
                    ...(mount.sourceIdentity === undefined ? {} : { sourceIdentity: mount.sourceIdentity }),
                    contentDigest: fileIdentity?.digest,
                    realization: mount.realization,
                    createHostPath:
                      mount.realization === "passthrough" && mount.createHostPath === false
                        ? false
                        : undefined,
                  };
                }
                case "volume":
                  return { ...common, store: mount.store, subpath: mount.subpath };
                case "tmpfs":
                  return { ...common, options: mount.options };
                case "inline":
                  return { ...common, mode: mount.mode, contentDigest: inlineMountDigest(mount) };
                default:
                  return mount satisfies never;
              }
            }),
          ),
      ),
      // Descriptors only: a new value behind the same source is delivered at the next start.
      secretFiles: hasSecretFiles(service) ? service.secretFiles : undefined,
      labels: Object.fromEntries(
        Object.entries(labels).filter(
          ([key]) =>
            key !== CREATE_CONFIG_LABEL &&
            key !== AGENT_SESSION_LABEL &&
            key !== HOST_PROXY_CONTRACT_LABEL &&
            key !== SSH_AGENT_OVERLAY_LABEL &&
            key !== GPG_AGENT_OVERLAY_LABEL,
        ),
      ),
      healthcheck: parked
        ? PARKED_HEALTHCHECK
        : yield* containerHealthcheck(service.healthcheck, plan, service),
      // A parked holder has no process of the service's to probe, like its disabled healthcheck.
      readiness:
        parked || service.readiness === undefined
          ? undefined
          : {
              ...service.readiness,
              target:
                service.readiness.target === undefined
                  ? undefined
                  : {
                      port: service.readiness.target.port,
                      transport: service.readiness.target.transport,
                    },
              command:
                service.readiness.executionTarget === "host"
                  ? service.readiness.command
                  : yield* compileServiceProbe(service.readiness, plan, service).pipe(
                      Result.mapError(
                        (issue) =>
                          new ServiceLoweringError({
                            service: service.name,
                            fragment: "healthcheck",
                            field: `readiness.${issue.field}`,
                            message: `The readiness probe cannot run in the container: ${issue.message}`,
                            remediation:
                              "Correct the service's readiness probe, or disable it with readiness: false.",
                          }),
                      ),
                    ),
              ...(service.readiness.executionTarget === "host"
                ? { hostRoot: scratchHostExecutionRoot(plan) }
                : {}),
            },
      exposedPorts: physicalListenerPorts(service.endpoints),
      publications: physicalPublications(service.endpoints).sort((a, b) =>
        canonicalJson(a).localeCompare(canonicalJson(b)),
      ),
      hostAliases: service.hostAliases,
      networks: Object.fromEntries(
        landoServiceNetworkAttachments(plan, service).map(({ name, aliases }) => [name, aliases]),
      ),
      knobs,
    };
  });

export const createConfigFingerprint = (
  plan: AppPlanBase,
  service: ServicePlan,
  labels: Readonly<Record<string, string>>,
  engine: EngineDialect = "libpod",
): Result.Result<string, ServiceLoweringError> =>
  Result.map(
    createConfigProjection(plan, service, labels),
    (projection) =>
      `v4:${sha256Hex(canonicalJson({ ...projection, runtimeSysctls: defaultContainerSysctls(engine) }))}`,
  );

const same = (left: unknown, right: unknown): boolean =>
  canonicalJson(left ?? null) === canonicalJson(right ?? null);

const changedKeys = (left: unknown, right: unknown): ReadonlyArray<string> => {
  const entries = (value: unknown) => new Map(Object.entries(Predicate.isObject(value) ? value : {}));
  const [before, after] = [entries(left), entries(right)];
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (key) => !same(before.get(key), after.get(key)),
  );
};

const byName = <T>(items: ReadonlyArray<T> | undefined, name: (item: T) => string) =>
  Object.fromEntries((items ?? []).map((item) => [name(item), item]));

const isBuilt = ({ artifact }: ServicePlan) =>
  artifact?.kind === "build" || (artifact?.kind === "ref" && artifact.origin === "build");

const isUserMount = (service: ServicePlan) => {
  const lando = new Set(
    service.mounts.flatMap(({ origin, target }) =>
      origin === undefined || origin === "authored" ? [] : [target],
    ),
  );
  return ({ target }: { readonly target: ServicePlan["mounts"][number]["target"] }) => !lando.has(target);
};

const ENVIRONMENT_SETTINGS_EXTENSION_KEY = "@lando/core/environment-settings";
const EnvironmentSettings = Schema.Struct({ keys: Schema.Array(Schema.String) });

/** Records in a service plan which variables `environment` and `env_file` gave the service. */
export const environmentSettingsExtension = (keys: ReadonlyArray<string>): ServicePlan["extensions"] =>
  keys.length === 0 ? {} : { [ENVIRONMENT_SETTINGS_EXTENSION_KEY]: { keys: keys.toSorted() } };

export const environmentSettings = ({
  extensions,
}: Pick<ServicePlan, "extensions">): ReadonlyArray<string> => {
  const recorded = extensions[ENVIRONMENT_SETTINGS_EXTENSION_KEY];
  return Schema.is(EnvironmentSettings)(recorded) ? recorded.keys : [];
};

interface PlannedService {
  readonly plan: AppPlanBase;
  readonly service: ServicePlan;
}

/**
 * The Landofile settings whose create config differs between two plans of one service, by name only.
 * Labels, mounts, and variables that Lando adds have no setting to name, so they are left out.
 */
export const changedCreateSettings = (
  previous: PlannedService,
  desired: PlannedService,
): ReadonlyArray<string> =>
  Result.gen(function* () {
    const before = yield* createConfigProjection(previous.plan, previous.service, {});
    const after = yield* createConfigProjection(desired.plan, desired.service, {});
    const differs = (...keys: ReadonlyArray<keyof typeof before>) =>
      keys.some((key) => !same(before[key], after[key]));
    const [oldMounts, newMounts] = [isUserMount(previous.service), isUserMount(desired.service)];
    const environment = new Set([previous.service, desired.service].flatMap(environmentSettings));
    const image =
      differs("artifact") && !(isBuilt(previous.service) && isBuilt(desired.service)) ? "image" : "build";
    return [
      ...(differs("artifact", "artifactProvenance") ? [image] : []),
      ...("command" in before && "command" in after
        ? [
            ...(same(before.command, after.command) ? [] : ["command"]),
            ...(same(before.entrypoint, after.entrypoint) ? [] : ["entrypoint"]),
            ...(before.supervision === undefined || after.supervision === undefined
              ? []
              : [
                  ...(before.supervision.stopSignal === after.supervision.stopSignal ? [] : ["stop_signal"]),
                  ...(before.supervision.stopTimeout === after.supervision.stopTimeout
                    ? []
                    : ["stop_grace_period"]),
                ]),
          ]
        : []),
      ...(differs("init") ? ["init"] : []),
      ...(differs("prepare") ? ["build.prepare"] : []),
      ...(differs("user") ? ["user"] : []),
      ...(differs("projectUser") ? ["projectUser"] : []),
      ...(differs("workingDirectory") ? ["working_dir"] : []),
      ...changedKeys(before.dotenv?.values, after.dotenv?.values).map((key) => `dotenv.${key}`),
      ...(before.dotenv?.file === after.dotenv?.file ? [] : ["dotenv.file"]),
      ...changedKeys(before.environment, after.environment)
        .filter((key) => environment.has(key))
        .map((key) => `environment.${key}`),
      ...changedKeys(
        byName(before.mounts.filter(oldMounts), ({ target }) => target),
        byName(after.mounts.filter(newMounts), ({ target }) => target),
      ).map((target) => `mounts.${target}`),
      ...changedKeys(
        byName(before.secretFiles, ({ name }) => name),
        byName(after.secretFiles, ({ name }) => name),
      ).map((name) => `secrets.${name}`),
      ...(differs("healthcheck") ? ["healthcheck"] : []),
      ...(differs("readiness") ? ["readiness"] : []),
      ...(differs("exposedPorts", "publications") ? ["endpoints"] : []),
      ...(differs("hostAliases") ? ["extra_hosts"] : []),
      ...(differs("networks") ? ["networks"] : []),
      ...changedKeys(before.knobs, after.knobs),
    ];
  }).pipe(Result.getOrElse((): ReadonlyArray<string> => []));

export interface LabelledService extends PlannedService {
  readonly labels: Readonly<Record<string, string>>;
}

/**
 * Whether two plans of one service give it different create configs, whatever the `open` facts turn out
 * to be. Two values of a variable are not compared while the desired one still reads a route URL.
 */
export const createConfigDiffers = (
  previous: LabelledService,
  desired: LabelledService,
  open: ReadonlySet<ServiceChangeFact>,
): boolean => {
  // Without an agent the service starts without the mounts its overlay adds.
  const mayGo = new Set(
    open.has("agent-forwarding")
      ? desired.service.mounts.flatMap(({ origin, target }) => (origin === "integration" ? [target] : []))
      : [],
  );
  const unknown = new Set(
    Object.entries(desired.service.environment).flatMap(([key, value]) =>
      isRouteText(value) && Object.hasOwn(previous.service.environment, key) ? [key] : [],
    ),
  );
  const settled = ({ plan, service, labels }: LabelledService) =>
    Result.map(createConfigProjection(plan, service, labels), (projection) => ({
      ...projection,
      ...(open.has("image-build")
        ? { artifact: undefined, artifactProvenance: undefined, prepare: undefined }
        : {}),
      environment: Object.fromEntries(
        Object.entries(projection.environment).filter(([key]) => !unknown.has(key)),
      ),
      mounts: open.has("private-file-copies")
        ? undefined
        : projection.mounts.filter(({ target }) => !mayGo.has(target)),
    }));
  return Result.match(Result.all([settled(previous), settled(desired)]), {
    onFailure: () => false,
    onSuccess: ([before, after]) => !same(before, after),
  });
};
