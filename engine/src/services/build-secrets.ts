import {
  type EnvironmentValueResolutionError,
  type HostApprovalRequiredError,
  ProviderInternalError,
  type SecretStoreError,
  type SecretsUnavailableError,
} from "@lando/sdk/errors";
import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import type { EnvironmentValueResolver, ResolvedBuildSecret } from "@lando/sdk/services";
import { Cause, type Context, Effect, Option, Result, Scope } from "effect";
import { type AdmissionError, hasAdmissionFailure } from "../execution/admission.ts";
import { admissionAwareResult } from "../lifecycle/failure-compensation.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import { unavailableSecrets } from "./needed-secrets.ts";

/** Reads a service's build secrets, called only once its image is about to be built. */
export type BuildSecretSource = (
  plan: AppPlanBase,
  service: ServicePlan,
) => Effect.Effect<
  ReadonlyArray<ResolvedBuildSecret>,
  | AdmissionError
  | SecretStoreError
  | EnvironmentValueResolutionError
  | HostApprovalRequiredError
  | ProviderInternalError
>;

export interface BuildSecrets {
  readonly resolve: BuildSecretSource;
  /** Everything the builds of `services`, and any that already failed, cannot get; or `undefined`. */
  readonly unavailable: (
    services: ReadonlyArray<ServicePlan>,
  ) => Effect.Effect<SecretStoreError | SecretsUnavailableError | undefined, AdmissionError>;
}

/** One resolver session for every image an operation builds, opened by the first that needs it. */
export const openBuildSecrets = Effect.fnUntraced(function* (
  resolver: Option.Option<Context.Service.Shape<typeof EnvironmentValueResolver>>,
  plan: AppPlanBase,
) {
  const scope = yield* Effect.scope;
  const session = yield* Effect.cached(
    Effect.gen(function* () {
      if (Option.isNone(resolver))
        return yield* new ProviderInternalError({
          providerId: plan.provider,
          operation: "buildArtifact",
          message: "Build secrets cannot be resolved in this runtime.",
          remediation: "Supply the environment value resolver in the runtime bootstrap.",
        });
      const sources = Object.values(plan.services).flatMap((service) => service.buildSecrets ?? []);
      if (sources.length > 0) yield* recheckProjectExposure(plan);
      return yield* Effect.provideService(resolver.value.openSession(), Scope.Scope, scope);
    }),
  );
  const failed: ServicePlan[] = [];
  return {
    resolve: (resolvedPlan, service) =>
      (service.buildSecrets?.length ?? 0) === 0
        ? Effect.succeed([])
        : Effect.flatMap(session, ({ resolveBuildSecrets }) =>
            resolveBuildSecrets(resolvedPlan, service),
          ).pipe(
            Effect.tapCause((cause) =>
              Cause.hasFails(cause) && !hasAdmissionFailure(cause)
                ? Effect.sync(() => failed.push(service))
                : Effect.void,
            ),
          ),
    unavailable: (services) =>
      session.pipe(
        Effect.flatMap((opened) =>
          unavailableSecrets(
            opened,
            plan,
            [...services, ...failed].map((service) => ({ service, build: true })),
          ),
        ),
        admissionAwareResult,
        Effect.map((result) => Result.getOrElse(result, () => undefined)),
      ),
  } satisfies BuildSecrets;
});
