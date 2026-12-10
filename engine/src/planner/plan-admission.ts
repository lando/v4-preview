import type { CapabilityError } from "@lando/sdk/errors";
import type { AppPlan, ProviderCapabilities, ProviderId, ServicePlan } from "@lando/sdk/schema";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type CapabilityContext,
  assertAuthoredNetworksSupported,
  assertComposeFieldsSupported,
  assertComposeKnobsSupported,
} from "./compose-capabilities.ts";
import { creationOnly, creationOnlyFailures } from "./plan-purpose.ts";
import {
  agentSocketCapabilityErrors,
  assertProjectUserSupported,
  assertServiceRunsSupported,
  mountResourceIntent,
  serviceResourceCapabilityErrors,
} from "./resource-capabilities.ts";

/** The plan fields a capability admission reads. */
export type AdmittedPlan = {
  readonly services: AppPlan["services"];
  readonly extensions: AppPlan["extensions"];
  readonly networking?: AppPlan["networking"];
  readonly events?: AppPlan["events"];
};

/**
 * Every provider capability a completed plan asks for, checked once for a fresh plan and once for a
 * cached one. A caller that acts on containers the app already has skips the creation-only
 * refusals; project-user mapping is a plan field, so it is asserted either way.
 */
export const assertPlanCreateAdmission = Effect.fnUntraced(function* (input: {
  readonly purpose: AppPlanPurpose;
  readonly capabilityContext: CapabilityContext;
  readonly plan: AdmittedPlan;
}) {
  const { purpose, plan, capabilityContext: context } = input;
  const { provider, capabilities } = context;
  yield* creationOnly(purpose, assertComposeKnobsSupported(context, plan.services));
  yield* creationOnly(
    purpose,
    assertServiceRunsSupported(provider, capabilities, plan.services, plan.events),
  );
  yield* creationOnly(purpose, assertAuthoredNetworksSupported(provider, capabilities, plan.networking));
  yield* creationOnly(purpose, assertComposeFieldsSupported(context, plan));
  yield* assertProjectUserSupported(provider, capabilities, plan.services);
});

/** Build artifacts, image pulls, bind mounts, and persistent storage: everything a create needs. */
export const assertServiceResourcesCreateAdmission = (input: {
  readonly purpose: AppPlanPurpose;
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;
  readonly service: string;
  readonly artifactBuild: boolean;
  readonly pullPolicy?: ServicePlan["pullPolicy"];
  readonly mounts: ServicePlan["mounts"];
}): Effect.Effect<void, CapabilityError> =>
  creationOnlyFailures(input.purpose, [
    ...serviceResourceCapabilityErrors(input.provider, input.capabilities, {
      name: input.service,
      artifactBuild: input.artifactBuild,
      ...(input.pullPolicy === undefined ? {} : { pullPolicy: input.pullPolicy }),
    }),
    ...serviceResourceCapabilityErrors(input.provider, input.capabilities, {
      name: input.service,
      ...mountResourceIntent(input.mounts),
    }),
  ]);

/** SSH and GPG agent sockets reach a service as a mount its container is created with. */
export const assertAgentSocketsCreateAdmission = (input: {
  readonly purpose: AppPlanPurpose;
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;
  readonly service: string;
  readonly hostSsh: boolean;
  readonly gpgForward: boolean;
}): Effect.Effect<void, CapabilityError> =>
  creationOnlyFailures(
    input.purpose,
    agentSocketCapabilityErrors(input.provider, input.capabilities, {
      name: input.service,
      hostSsh: input.hostSsh,
      gpgForward: input.gpgForward,
    }),
  );
