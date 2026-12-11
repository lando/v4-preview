import { CapabilityError, PublicationUnsupportedError } from "@lando/sdk/errors";
import type {
  EventsPlan,
  MountPlan,
  ProviderCapabilities,
  ProviderId,
  ServicePlan,
  ServiceProjectUser,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { isEphemeralStep } from "../operations/event-step-availability.ts";
import { SSH_AGENT_FEATURE_ID } from "../subsystems/ssh/api.ts";
import {
  missingCapability,
  providerSatisfiesCapability,
  serviceArtifactBuildRemediation,
  serviceBindRemediation,
} from "./compose-capabilities.ts";

/**
 * The provider capabilities a service's mounts need. Inline files are realized
 * as read-only binds of private copies, so they need bind mounts too.
 */
export const mountResourceIntent = (
  mounts: ReadonlyArray<MountPlan>,
): { readonly bindMounts: boolean; readonly persistentStorage: boolean } => {
  let bindMounts = false;
  let persistentStorage = false;
  for (const mount of mounts) {
    switch (mount.type) {
      case "bind":
      case "inline":
        bindMounts = true;
        break;
      case "volume":
        persistentStorage = true;
        break;
      case "tmpfs":
        break;
      default:
        mount satisfies never;
    }
  }
  return { bindMounts, persistentStorage };
};

export const serviceResourceCapabilityErrors = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  intent: {
    readonly name: string;
    readonly bindMounts?: boolean;
    readonly artifactBuild?: boolean;
    readonly persistentStorage?: boolean;
    readonly pullPolicy?: ServicePlan["pullPolicy"];
  },
): readonly CapabilityError[] => {
  const errors: CapabilityError[] = [];
  if (intent.bindMounts && (!capabilities.bindMounts || capabilities.bindMountPerformance === "none"))
    errors.push(
      missingCapability(
        provider,
        intent.name,
        "bind mount",
        "bindMounts",
        serviceBindRemediation(intent.name),
      ),
    );
  if (intent.artifactBuild && !capabilities.artifactBuild)
    errors.push(
      missingCapability(
        provider,
        intent.name,
        "artifact build",
        "artifactBuild",
        serviceArtifactBuildRemediation(intent.name),
      ),
    );
  if (intent.persistentStorage && !capabilities.persistentStorage)
    errors.push(
      missingCapability(
        provider,
        intent.name,
        "persistent storage",
        "persistentStorage",
        `Choose a provider with persistent storage support or remove persistent storage from service ${intent.name}.`,
      ),
    );
  if ((intent.pullPolicy === "always" || intent.pullPolicy === "never") && !capabilities.artifactPull)
    errors.push(
      missingCapability(
        provider,
        intent.name,
        `pull_policy: ${intent.pullPolicy}`,
        "artifactPull",
        `Remove pull_policy from service ${intent.name}, or select a provider that pulls images.`,
      ),
    );
  return errors;
};

export const assertServiceInitSupported = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  services: Readonly<Record<string, { readonly name: string; readonly init?: boolean | undefined }>>,
): Effect.Effect<void, CapabilityError> => {
  const service = Object.values(services).find((service) => service.init === true);
  return service === undefined || capabilities.serviceInit === true
    ? Effect.void
    : Effect.fail(
        missingCapability(
          provider,
          service.name,
          "native container init",
          "serviceInit",
          `Choose a provider with native service init support or set init: false on service ${service.name}.`,
        ),
      );
};

export const assertParkedServicesSupported = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  services: ReadonlyArray<string>,
): Effect.Effect<void, CapabilityError> => {
  const [service] = services;
  return service === undefined || capabilities.parkedServices === true
    ? Effect.void
    : Effect.fail(
        missingCapability(
          provider,
          service,
          "parked start",
          "parkedServices",
          `Start service ${service} without parking it, or choose a provider that supports parked services.`,
        ),
      );
};

export const ephemeralStepsUnsupported = (provider: string): CapabilityError =>
  new CapabilityError({
    message: "Event steps with ephemeral: true require provider capability ephemeralServiceRun.",
    feature: "ephemeral event steps",
    capability: "ephemeralServiceRun",
    providerId: provider,
    remediation:
      "Choose a provider that runs one-off service containers, or remove ephemeral: true from the event steps.",
  });

/** Steps that run in a one-off container of their service need a provider that creates one. */
export const assertEphemeralStepsSupported = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  used: boolean,
): Effect.Effect<void, CapabilityError> =>
  !used || capabilities.ephemeralServiceRun === true
    ? Effect.void
    : Effect.fail(ephemeralStepsUnsupported(provider));

/** Whether any active compiled event step runs in a one-off container. */
export const planUsesEphemeralSteps = (events: EventsPlan | undefined): boolean =>
  Object.values(events ?? {}).some((steps) =>
    steps.some((entry) => entry.status === "active" && isEphemeralStep(entry.step)),
  );

/** How the provider must run a plan's service containers: native init and one-off event-step copies. */
export const assertServiceRunsSupported = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  services: Parameters<typeof assertServiceInitSupported>[2],
  events: EventsPlan | undefined,
): Effect.Effect<void, CapabilityError> =>
  assertServiceInitSupported(provider, capabilities, services).pipe(
    Effect.andThen(assertEphemeralStepsSupported(provider, capabilities, planUsesEphemeralSteps(events))),
  );

export const assertRouteNetworkingSupported = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  hasRoutes: boolean,
): Effect.Effect<void, CapabilityError> =>
  hasRoutes && !capabilities.sharedCrossAppNetwork
    ? Effect.fail(
        new CapabilityError({
          message: "Routes require provider capability sharedCrossAppNetwork.",
          feature: "routes",
          capability: "sharedCrossAppNetwork",
          providerId: String(provider),
          remediation: "Choose a provider with shared cross-app networking or remove the authored routes.",
        }),
      )
    : Effect.void;

export const agentSocketCapabilityErrors = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  intent: { readonly name: string; readonly hostSsh: boolean; readonly gpgForward: boolean },
): readonly CapabilityError[] => {
  if (providerSatisfiesCapability(capabilities, "agentSocket")) return [];
  const errors: CapabilityError[] = [];
  if (intent.hostSsh)
    errors.push(
      missingCapability(
        provider,
        intent.name,
        SSH_AGENT_FEATURE_ID,
        "agentSocket",
        "Select a provider that advertises agentSocket delivery or set sshAgent.sidecar to true to use best-effort sidecar forwarding.",
      ),
    );
  if (intent.gpgForward)
    errors.push(
      missingCapability(
        provider,
        intent.name,
        "lando.gpg-agent",
        "agentSocket",
        "Select a provider with agentSocket delivery or disable gpgAgent.forward.",
      ),
    );
  return errors;
};

export const requiredLogSourceCapabilityError = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  source: { readonly name: string; readonly id?: string },
): CapabilityError | undefined =>
  capabilities.serviceLogSources || source.id === undefined
    ? undefined
    : missingCapability(
        provider,
        source.name,
        `required follow log source ${source.id}`,
        "serviceLogSources",
        `Use strategy: redirect for service ${source.name} log source ${source.id}, or choose a provider that advertises serviceLogSources.`,
      );

export const publicationCapabilityError = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  intent: { readonly name: string; readonly published: boolean },
): PublicationUnsupportedError | undefined =>
  intent.published && capabilities.hostPortPublish === "none"
    ? new PublicationUnsupportedError({
        message: `Provider ${provider} cannot publish endpoints for service ${intent.name}.`,
        providerId: provider,
        service: intent.name,
        capability: "hostPortPublish",
        remediation: `Choose a provider with host port publish support or make service ${intent.name} endpoints internal.`,
      })
    : undefined;

/**
 * The one project-user admission rule: a provider that cannot map one
 * container id to the host user fails an explicit request. Fresh planning and
 * a cache hit both call it, so a plan written under a different engine never
 * runs with a mapping the current provider cannot make.
 */
export const projectUserMappingCapabilityError = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  serviceName: string,
): CapabilityError | undefined =>
  capabilities.projectUserMapping !== "unsupported"
    ? undefined
    : missingCapability(
        provider,
        serviceName,
        "project user mapping",
        "projectUserMapping",
        `Set services.${serviceName}.projectUser to false to keep the container default identity, or choose a provider that maps one container id to the host user.`,
      );

export const projectUserCapabilityErrors = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  services: ReadonlyArray<{
    readonly name: string;
    readonly projectUser?: ServiceProjectUser | undefined;
    readonly projectUserExplanation?: {
      readonly state: string;
      readonly explicit: boolean;
    };
  }>,
): readonly CapabilityError[] =>
  services.flatMap((service) => {
    const realizationRequired =
      service.projectUser !== undefined ||
      (service.projectUserExplanation?.state === "provider-unsupported" &&
        service.projectUserExplanation.explicit);
    if (!realizationRequired) return [];
    const error = projectUserMappingCapabilityError(provider, capabilities, service.name);
    return error === undefined ? [] : [error];
  });

/**
 * Fails a plan whose services require a project-user mapping the provider
 * cannot realize. Fresh planning fails explicit authoring before it builds the
 * plan; a cache hit runs the same admission so a plan written under another
 * engine cannot run unmapped.
 */
export const assertProjectUserSupported = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  services: Readonly<
    Record<
      string,
      {
        readonly name: string;
        readonly projectUser?: ServiceProjectUser | undefined;
        readonly projectUserExplanation?: { readonly state: string; readonly explicit: boolean };
      }
    >
  >,
): Effect.Effect<void, CapabilityError> =>
  Effect.forEach(projectUserCapabilityErrors(provider, capabilities, Object.values(services)), Effect.fail, {
    discard: true,
  });
