import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import {
  AGENT_SOCKET_CONTAINER_DIR,
  type AppPlanBase,
  BUILD_PREPARE_EXTENSION_KEY,
  BuildPrepareStamp,
  GPG_AGENT_SOCKET_NAME,
  SSH_AGENT_SOCKET_NAME,
  type ServicePlan,
  isCoreServiceEnvKey,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { processOwnedKnobs, serviceProcessIdentity, serviceProcessIntent } from "./command-supervision.ts";
import { acceleratedMountVolume } from "./container-mounts.ts";
import { containerHealthcheck } from "./create-values.ts";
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

const agentEnvironment: Readonly<Record<string, string>> = {
  SSH_AUTH_SOCK: `${AGENT_SOCKET_CONTAINER_DIR.ssh}/${SSH_AGENT_SOCKET_NAME}`,
  GNUPGHOME: "/tmp/lando-gnupg",
  LANDO_GPG_AGENT_SOCKET: `${AGENT_SOCKET_CONTAINER_DIR.gpg}/${GPG_AGENT_SOCKET_NAME}`,
  LANDO_GPG_KEYRING: "/run/lando/gpg-agent-keys",
};
export const createConfigFingerprint = (
  plan: AppPlanBase,
  service: ServicePlan,
  labels: Readonly<Record<string, string>>,
): Result.Result<string, ServiceLoweringError> =>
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
      sessionMountTargets.add("/run/lando/gpg-agent-keys");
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
    const projection = {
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
    return `v4:${sha256Hex(canonicalJson(projection))}`;
  });
