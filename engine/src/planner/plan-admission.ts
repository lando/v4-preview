import type { CapabilityError, PublicationUnsupportedError } from "@lando/sdk/errors";
import type { AppPlan, ProviderCapabilities, ProviderId, ServicePlan } from "@lando/sdk/schema";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect } from "effect";
import type { ActivationPlan } from "../services/app-feature-types.ts";
import { assertSupervisedStopSettings } from "./command-supervision.ts";
import {
  type CapabilityContext,
  appFeatureCapabilityError,
  assertAuthoredNetworksSupported,
  assertComposeFieldsSupported,
  assertComposeKnobsSupported,
  providerSatisfiesCapability,
} from "./compose-capabilities.ts";
import { creationOnly, creationOnlyFailures } from "./plan-purpose.ts";
import {
  agentSocketCapabilityErrors,
  assertProjectUserSupported,
  assertRouteNetworkingSupported,
  assertServiceRunsSupported,
  mountResourceIntent,
  publicationCapabilityError,
  serviceResourceCapabilityErrors,
} from "./resource-capabilities.ts";

/**
 * A service's create-only resource intent, read from the plan rather than from the drafts it was
 * assembled from, so a fresh and a cached plan are admitted from the same facts.
 */
const serviceResourceIntent = (service: ServicePlan) => ({
  name: String(service.name),
  artifactBuild: service.artifact?.kind === "build",
  ...(service.pullPolicy === undefined ? {} : { pullPolicy: service.pullPolicy }),
  ...mountResourceIntent(service.mounts),
});

/** An activated app feature's provider capability requirements, in activation order. */
const appFeatureRefusals = (
  provider: ProviderId,
  capabilities: ProviderCapabilities,
  activations: ReadonlyArray<ActivationPlan>,
): ReadonlyArray<CapabilityError> =>
  activations.flatMap((activation) =>
    (activation.feature.definition.requires?.providerCapabilities ?? []).flatMap((capability) =>
      providerSatisfiesCapability(capabilities, capability)
        ? []
        : [appFeatureCapabilityError(provider, activation.feature.id, capability)],
    ),
  );

/**
 * Every provider capability a completed plan asks of the provider that would create it.
 *
 * One admission for a fresh plan and for a plan read back from the app-plan cache, so a cached
 * plan can never admit a create that a fresh plan refuses. The caller's `purpose` decides whether
 * the creation-only refusals (supervised stop settings, Compose knobs and fields, native init and
 * one-off event-step containers, networks, resources, publication, route networking, app features)
 * fail it;
 * project-user mapping is a plan field and is asserted either way. Agent sockets are asserted while the services resolve (a fresh plan) and again at
 * activation by the overlay admission, so a cached plan cannot reach provider action without one.
 */
export const assertPlanCreateAdmission = Effect.fnUntraced(function* (input: {
  readonly purpose: AppPlanPurpose;
  readonly appRoot: string;
  readonly capabilityContext: CapabilityContext;
  readonly plan: AppPlan;
  readonly activations: ReadonlyArray<ActivationPlan>;
  readonly routerEnabled: boolean;
}) {
  const { purpose, capabilityContext: context, plan } = input;
  const { provider, capabilities } = context;
  // Creation-only refusals, in the order the planner raised them before assembly owned them:
  // supervised stop settings, app features, then each service's resources and publication, then
  // route networking.
  yield* creationOnly(purpose, assertSupervisedStopSettings(input.appRoot, plan.services));
  yield* creationOnlyFailures(purpose, appFeatureRefusals(provider, capabilities, input.activations));
  for (const service of Object.values(plan.services)) {
    const intent = serviceResourceIntent(service);
    yield* creationOnlyFailures(purpose, serviceResourceCapabilityErrors(provider, capabilities, intent));
    const publicationError = publicationCapabilityError(provider, capabilities, {
      name: intent.name,
      published: service.endpoints.some((endpoint) => endpoint.kind === "published"),
    });
    yield* creationOnlyFailures(purpose, publicationError === undefined ? [] : [publicationError]);
  }
  yield* creationOnly(
    purpose,
    assertRouteNetworkingSupported(provider, capabilities, input.routerEnabled && plan.routes.length > 0),
  );
  yield* creationOnly(purpose, assertComposeKnobsSupported(context, plan.services));
  yield* creationOnly(
    purpose,
    assertServiceRunsSupported(provider, capabilities, plan.services, plan.events),
  );
  yield* creationOnly(purpose, assertAuthoredNetworksSupported(provider, capabilities, plan.networking));
  yield* creationOnly(purpose, assertComposeFieldsSupported(context, plan));
  yield* assertProjectUserSupported(provider, capabilities, plan.services);
});

/**
 * SSH and GPG agent sockets reach a service as a mount its container is created with. Services
 * resolve these while planning; activation re-admits them for every plan it applies.
 */
export const assertAgentSocketsCreateAdmission = (input: {
  readonly purpose: AppPlanPurpose;
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;
  readonly service: string;
  readonly hostSsh: boolean;
  readonly gpgForward: boolean;
}): Effect.Effect<void, CapabilityError | PublicationUnsupportedError> =>
  creationOnlyFailures(
    input.purpose,
    agentSocketCapabilityErrors(input.provider, input.capabilities, {
      name: input.service,
      hostSsh: input.hostSsh,
      gpgForward: input.gpgForward,
    }),
  );
