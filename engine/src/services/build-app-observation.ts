import type { AppPlanBase } from "@lando/sdk/schema";
import type { ProviderError, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Cause, Context, Effect } from "effect";
import type { AppBuildInput } from "./build-app-step-runner.ts";

type BuildActivation = {
  readonly observations: ReadonlyMap<string, ServiceRuntimeInfo> | undefined;
  readonly wave: { readonly plan: AppPlanBase; readonly index: number } | undefined;
};
export const ActivationObservations = Context.Reference<BuildActivation | undefined>(
  "@lando/engine/ActivationBuildObservations",
  { defaultValue: () => undefined },
);

export const withActivationObservations = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  observations: ReadonlyMap<string, ServiceRuntimeInfo> | undefined,
  wave?: BuildActivation["wave"],
): Effect.Effect<A, E, R> =>
  effect.pipe(Effect.provideService(ActivationObservations, { observations, wave }));

/** One memoized inspection per service in this phase; only typed failures are cache misses. */
export const makeAppBuildObservation = (input: AppBuildInput) => {
  type Service = Parameters<typeof input.provider.inspect>[0]["service"];
  const observations = new Map<Service, Effect.Effect<ServiceRuntimeInfo | undefined, ProviderError>>();
  const inspect = (service: Service) =>
    input.provider
      .inspect({ app: input.plan.id, service })
      .pipe(
        Effect.catchCause((cause) =>
          cause.reasons.every(Cause.isFailReason) ? Effect.succeed(undefined) : Effect.failCause(cause),
        ),
      );
  const observe = Effect.fnUntraced(function* (service: Service) {
    const initial = (yield* ActivationObservations)?.observations?.get(service);
    if (initial !== undefined) return initial;
    let observation = observations.get(service);
    if (observation === undefined) {
      observation = yield* Effect.cached(inspect(service));
      observations.set(service, observation);
    }
    return yield* observation;
  });
  return { observe, inspect };
};
