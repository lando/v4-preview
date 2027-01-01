import { causeRemediation } from "@lando/sdk/command-result";
import { GlobalAppError } from "@lando/sdk/errors";
import type {
  AppPlan,
  AppPlanBase,
  ServiceContainerChange,
  ServiceName,
  ServicePlan,
  StartedServiceArtifact,
} from "@lando/sdk/schema";
import { type ApplyOptions, type BuiltPlan, EnvironmentValueResolver } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { isAdmissionError } from "../execution/admission.ts";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import { settleOrdinaryFailure } from "../lifecycle/failure-compensation.ts";
import { rejoinAppliedRouterAppNetworks } from "../lifecycle/router-networks.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import {
  type PreparedDebuggerOverlay,
  prepareDebuggerOverlay,
  projectDebuggerOverlay,
} from "../subsystems/start-overlay-registry.ts";
import { withGlobalConsumerReservation } from "./global-consumer-lease.ts";
import {
  type GlobalSiblingRemoval,
  advanceGlobalRecordedPlan,
  retireGlobalReplacement,
} from "./global-retained-plan.ts";
import { selectGlobalGroupPlan } from "./global-selected-plan.ts";
import { publishStartWarnings } from "./start-warnings.ts";

export const serviceGroups = (
  services: ReadonlyArray<ServicePlan>,
  bindings: ReadonlyArray<ReadonlyArray<string>> = [],
): ReadonlyArray<ReadonlyArray<ServicePlan>> => {
  const byName = new Map(services.map((service) => [service.name, service]));
  const remaining = new Set(services.map((service) => service.name));
  const groups: Array<ReadonlyArray<ServicePlan>> = [];
  for (const service of services) {
    if (!remaining.has(service.name)) continue;
    const members = new Set([service.name]);
    for (const name of members) {
      for (const candidate of services) {
        if (!remaining.has(candidate.name)) continue;
        if (
          candidate.name === name ||
          bindings.some((binding) => binding.includes(name) && binding.includes(candidate.name)) ||
          candidate.dependsOn.some((dependency) => dependency.service === name) ||
          byName.get(name)?.dependsOn.some((dependency) => dependency.service === candidate.name)
        ) {
          members.add(candidate.name);
          remaining.delete(candidate.name);
        }
      }
    }
    groups.push(services.filter((candidate) => members.has(candidate.name)));
  }
  return groups;
};

export const applyGlobalServiceGroups = Effect.fn("GlobalServices.applyGroups")(function* <
  E,
  R,
  AdmissionE = never,
  AdmissionR = never,
>(
  plan: AppPlan,
  apply: {
    readonly provider: PreparedRuntimeProvider;
    readonly services: ReadonlyArray<ServicePlan>;
    readonly replacement?: AppPlanBase;
    readonly options: Pick<ApplyOptions, "complete" | "reconcile" | "signal">;
    readonly recordedPlan?: AppPlanBase;
    readonly previousPlan?: AppPlanBase;
    /** The unfiltered record a recreated data volume is judged against. */
    readonly volumeBaseline?: AppPlanBase;
    readonly recordedDisabledIds?: ReadonlyArray<string>;
    readonly bindings?: ReadonlyArray<ReadonlyArray<string>>;
    readonly removals?: ReadonlyArray<GlobalSiblingRemoval>;
    readonly exclusive?: ReadonlyArray<string>;
    readonly beforeApply?: Effect.Effect<void, AdmissionE, AdmissionR>;
    readonly preparedOverlays?: PreparedDebuggerOverlay;
  },
  build: (plan: AppPlan) => Effect.Effect<BuiltPlan<AppPlan>, E, R>,
) {
  const selectedPlan: AppPlan = {
    ...plan,
    services: Object.fromEntries(apply.services.map((service) => [service.name, service])),
  };
  yield* recheckProjectExposure(selectedPlan);
  // Once before the group fan-out, so a failing group build still reports them.
  yield* publishStartWarnings(selectedPlan);
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  const preparedOverlays = apply.preparedOverlays ?? (yield* prepareDebuggerOverlay(selectedPlan));
  let recordedPlan = apply.recordedPlan ?? plan;
  let appliedServices: AppPlan["services"] = {};
  const artifacts = new Map<string, StartedServiceArtifact>();
  const changes = new Map<string, ServiceContainerChange>();
  const credentialUnready = new Set<ServiceName>();
  const credentials: NonNullable<
    Effect.Success<ReturnType<typeof applyActivation>>["credentialChanges"]
  >[number][] = [];
  const outcomes = yield* Effect.forEach(
    apply.replacement === undefined ? serviceGroups(apply.services, apply.bindings) : [apply.services],
    (group) =>
      Effect.gen(function* () {
        const names = new Set<string>(group.map((service) => service.name));
        const removals = (apply.removals ?? []).filter((removal) =>
          removal.binding.some((id) => names.has(id)),
        );
        const result = yield* settleOrdinaryFailure(
          Effect.gen(function* () {
            const built = yield* build(selectGlobalGroupPlan(plan, names));
            for (const [name, artifact] of built.artifacts) artifacts.set(name, artifact);
            const { plan: builtPlan, certificates } = yield* prepareServiceCertificates(built.plan);
            if (apply.beforeApply !== undefined) yield* apply.beforeApply;
            const removalIds = removals.map(({ observation }) => String(observation.service));
            const candidateServices = { ...appliedServices, ...builtPlan.services };
            const coversPlan =
              apply.options.complete === true &&
              Object.keys(plan.services).every((id) => Object.hasOwn(candidateServices, id));
            const candidateRecordedPlan =
              apply.recordedPlan === undefined || coversPlan
                ? { ...plan, services: { ...plan.services, ...candidateServices } }
                : yield* advanceGlobalRecordedPlan(
                    recordedPlan,
                    builtPlan,
                    apply.recordedDisabledIds ?? [],
                    new Set(removalIds),
                  );
            const runtimePlan = projectDebuggerOverlay(builtPlan, preparedOverlays);
            const applied = yield* withGlobalConsumerReservation(
              builtPlan,
              [...names],
              applyActivation({
                provider: apply.provider,
                plan: runtimePlan,
                credentialPlan: plan,
                alsoHandled: [
                  ...apply.services.map(({ name }) => name),
                  ...(apply.removals ?? []).map(({ observation }) => observation.service),
                ],
                previousPlan: apply.previousPlan,
                ...(apply.volumeBaseline === undefined ? {} : { volumeBaseline: apply.volumeBaseline }),
                certificates,
                ...apply.options,
                environment: session,
                ...(apply.recordedPlan === undefined ? {} : { recordedPlan: candidateRecordedPlan }),
                completionPlan: candidateRecordedPlan,
                beforeApply: Effect.gen(function* () {
                  if (apply.beforeApply !== undefined) yield* apply.beforeApply;
                  if (apply.replacement !== undefined)
                    yield* retireGlobalReplacement(apply.provider, apply.replacement, plan);
                  for (const removal of removals)
                    yield* apply.provider.bringDownObserved(removal.observation, "remove");
                }),
                // A step after the provider apply can still fail this group, but its record is saved.
                applyJournal: {
                  recordIntent: Effect.void,
                  complete: Effect.sync(() => {
                    recordedPlan = candidateRecordedPlan;
                    appliedServices = candidateServices;
                  }),
                },
              }),
              [...(apply.exclusive ?? []).filter((id) => names.has(id)), ...removalIds],
            );
            yield* rejoinAppliedRouterAppNetworks({
              provider: apply.provider,
              plan: candidateRecordedPlan,
              appliedServices: Object.values(builtPlan.services).map((service) => service.name),
              changes: applied.services,
            });
            for (const [name, change] of Object.entries(applied.services ?? {})) changes.set(name, change);
            credentials.push(...(applied.credentialChanges ?? []));
            for (const name of applied.credentialUnready ?? []) credentialUnready.add(name);
          }),
        );
        if (Result.isFailure(result) && isAdmissionError(result.failure)) return yield* result.failure;
        return { names, result };
      }),
    { concurrency: 1 },
  );
  const failures = outcomes.flatMap(({ names, result }) =>
    Result.isFailure(result) ? [{ names: [...names], error: result.failure }] : [],
  );
  const startedNames = new Set(
    outcomes.flatMap(({ names, result }) => (Result.isSuccess(result) ? [...names] : [])),
  );
  const services = Object.values(recordedPlan.services).filter((service) => startedNames.has(service.name));
  return {
    builtPlan: recordedPlan,
    services,
    failures,
    artifacts,
    changes: Object.fromEntries(changes),
    credentialUnready,
    ...(credentials.length === 0 ? {} : { credentialChanges: credentials }),
  };
}, Effect.scoped);

export const globalServiceGroupError = <E>(
  operation: "start" | "rebuild",
  outcome: {
    readonly services: ReadonlyArray<ServicePlan>;
    readonly failures: ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly error: E }>;
  },
): GlobalAppError | E | undefined => {
  const firstFailure = outcome.failures[0];
  if (firstFailure === undefined) return undefined;
  if (outcome.services.length === 0) return firstFailure.error;
  const failed = outcome.failures.flatMap((failure) => failure.names);
  const running = outcome.services.map((service) => service.name);
  return new GlobalAppError({
    operation,
    message: `Global ${failed.length === 1 ? "service" : "services"} ${failed.join(", ")} failed to ${operation}; ${running.join(", ")} ${running.length === 1 ? "is" : "are"} running.`,
    remediation:
      causeRemediation(firstFailure.error) ??
      (operation === "start"
        ? "Fix the error above, then run `lando global:start` to retry the global services. Run `lando doctor` if the failure persists."
        : "Fix the error above, then run `lando global:rebuild`. Run `lando doctor` if the failure persists."),
    cause: firstFailure.error,
  });
};
