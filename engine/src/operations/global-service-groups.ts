import { causeRemediation } from "@lando/sdk/command-result";
import { canonicalJson } from "@lando/sdk/digest";
import { GlobalAppError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type ServiceContainerChange,
  type ServiceName,
  ServicePlan,
  type StartedServiceArtifact,
} from "@lando/sdk/schema";
import {
  type ApplyOptions,
  type BuiltPlan,
  EnvironmentValueResolver,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import { settleOrdinaryFailure } from "../lifecycle/failure-compensation.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import {
  type PreparedDebuggerOverlay,
  prepareDebuggerOverlay,
  projectDebuggerOverlay,
  stripStartOverlays,
} from "../subsystems/start-overlay-registry.ts";
import { withGlobalConsumerReservation } from "./global-consumer-lease.ts";
import {
  type GlobalSiblingRemoval,
  advanceGlobalRecordedPlan,
  retireGlobalReplacement,
} from "./global-retained-plan.ts";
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

const encodeServices = Schema.encodeEffect(Schema.Record(Schema.String, ServicePlan));

/**
 * Whether the provider's record holds what this group was about to record for each of its services.
 * Start overlays never reach a record, so neither side is compared with them.
 */
const recordHoldsGroup = Effect.fn("GlobalServices.recordHoldsGroup")(function* (
  candidate: AppPlanBase,
  names: ReadonlySet<string>,
) {
  const saved = yield* (yield* RuntimeProviderRegistry).readAppliedPlanStrict(candidate);
  const encodeGroup = (plan: AppPlanBase) =>
    encodeServices(
      Object.fromEntries(
        Object.entries(stripStartOverlays(plan).services).filter(([name]) => names.has(name)),
      ),
    ).pipe(Effect.map(canonicalJson));
  return saved !== undefined && (yield* encodeGroup(saved)) === (yield* encodeGroup(candidate));
});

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
            const built = yield* build({
              ...plan,
              services: Object.fromEntries(
                Object.entries(plan.services).filter(([, service]) => names.has(service.name)),
              ),
            });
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
            const advance = () => {
              recordedPlan = candidateRecordedPlan;
              appliedServices = candidateServices;
            };
            const runtimePlan = projectDebuggerOverlay(builtPlan, preparedOverlays);
            const applied = yield* withGlobalConsumerReservation(
              builtPlan,
              [...names],
              applyActivation({
                provider: apply.provider,
                plan: runtimePlan,
                credentialPlan: plan,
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
                    yield* retireGlobalReplacement(apply.provider, apply.replacement, builtPlan);
                  for (const removal of removals)
                    yield* apply.provider.bringDownObserved(removal.observation, "remove");
                }),
              }),
              [...(apply.exclusive ?? []).filter((id) => names.has(id)), ...removalIds],
            ).pipe(
              // A provider saves its record before the last steps that can fail, and the next group
              // must not write older metadata over it. An unreadable record fails that group's apply.
              Effect.tapError(() =>
                Effect.gen(function* () {
                  if (apply.recordedPlan === undefined) return;
                  if (yield* recordHoldsGroup(candidateRecordedPlan, names)) advance();
                }).pipe(Effect.ignore),
              ),
            );
            for (const [name, change] of Object.entries(applied.services ?? {})) changes.set(name, change);
            credentials.push(...(applied.credentialChanges ?? []));
            for (const name of applied.credentialUnready ?? []) credentialUnready.add(name);
            advance();
          }),
        );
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
