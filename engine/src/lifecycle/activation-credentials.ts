import { RedactionService } from "@lando/redaction/service";
import { ProviderCapabilityError } from "@lando/sdk/errors";
import { type AppPlanBase, type ServiceName, type VolumeCreationFact, planDataId } from "@lando/sdk/schema";
import {
  type ApplyResult,
  type EnvironmentValueResolverSession,
  PathsService,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { Effect, Exit, Option, Ref, Result, Semaphore } from "effect";
import { catalogCandidate, catalogDatabase } from "../operations/database-convergence/catalog.ts";
import { makeCredentialClock } from "../operations/database-convergence/credential-clock.ts";
import { readinessSupervisorBudgetMs } from "../operations/service-readiness-budget.ts";
import {
  attemptActivationCredential,
  boundCredentialAttempt,
  credentialBudgetMs,
} from "./activation-credential-attempt.ts";
import { completeActivationCredentials } from "./activation-credential-completion.ts";
import {
  type CredentialAttempt,
  type DatabaseTarget,
  type HealthyContinuation,
  activationDatabaseTargets,
  credentialGateError,
  credentialGateFailure,
  credentialWorkAfterApply,
} from "./activation-credential-policy.ts";
import {
  type AdminSeedUnavailableNotice,
  observeUnmanagedCredentials,
  publishAdminSeedUnavailable,
} from "./activation-credential-warnings.ts";
import { createdVolumes as operationCreatedVolumes } from "./created-volumes.ts";
import {
  type CredentialConvergenceOutcome,
  failedBefore,
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "./credential-convergence-failures.ts";
import { settleOrdinaryFailure } from "./failure-compensation.ts";
import { routeOwnerFromPlan } from "./route-owner.ts";
import { coordinatedServiceVolume } from "./volume-coordination.ts";

type CredentialPhase =
  | { readonly kind: "inline"; readonly containerId: string }
  | { readonly kind: "residual" | "observe-only" };

export type ActivationCredentialWorker = NonNullable<
  Effect.Success<ReturnType<typeof makeActivationCredentialWorker>>
>;

/**
 * One activation's credential budget and results. An activation that needs several applies shares
 * one worker between them; outcomes are recorded once, when the worker's scope closes.
 */
export const makeActivationCredentialWorker = Effect.fn("Activation.makeCredentialWorker")(function* (input: {
  readonly plan: AppPlanBase;
  readonly previousPlan?: AppPlanBase | undefined;
  readonly desiredPlan?: AppPlanBase | undefined;
  readonly complete?: boolean;
  readonly provider: RuntimeProviderShape;
  readonly session: EnvironmentValueResolverSession;
}) {
  const { plan, previousPlan, provider, session } = input;
  const retainedViews = [input.desiredPlan, input.complete === true ? undefined : previousPlan].flatMap(
    (view) => (view?.provider === plan.provider && planDataId(view) === planDataId(plan) ? [view] : []),
  );
  const retainedIn = (view: AppPlanBase) =>
    Object.values(view.services).filter((service) => plan.services[service.name] === undefined);
  const retained = retainedViews.flatMap(retainedIn);
  const targets = activationDatabaseTargets(plan, retained);
  if (targets.size === 0) return undefined;
  const paths = yield* Effect.serviceOption(PathsService);
  const redaction = yield* Effect.serviceOption(RedactionService);
  const store = yield* StateStore;
  const unsupported =
    provider.healthyDependencyContinuation !== true
      ? "healthyDependencyContinuation"
      : !provider.capabilities.serviceExec
        ? "serviceExec"
        : provider.observeBoundVolume === undefined
          ? "observeBoundVolume"
          : undefined;
  const missing =
    unsupported ??
    (Option.isNone(paths) || Option.isNone(redaction) ? "credentialConvergenceContext" : undefined);
  if (missing !== undefined) {
    for (const consumer of Object.values(plan.services)) {
      for (const edge of consumer.dependsOn) {
        if (!edge.required || edge.condition !== "service_healthy") continue;
        const target = targets.get(edge.service);
        if (target === undefined || !target.isCatalogCandidate()) continue;
        return yield* new ProviderCapabilityError({
          providerId: provider.id,
          operation: "database-credential-convergence",
          capability: missing,
          requiredValue: true,
          actualValue: false,
          details: { service: consumer.name, dependency: target.service.name },
          message: `Cannot start ${consumer.name}: preparing credentials for database ${target.service.name} requires ${missing}.`,
          remediation:
            missing === "credentialConvergenceContext"
              ? "Supply PathsService and RedactionService in the activation context, then retry the same command with the same selection."
              : "Use a runtime and provider that support database credential convergence, then retry the same command with the same selection.",
        });
      }
    }
  }
  if (Option.isNone(paths) || Option.isNone(redaction)) return undefined;
  const ownerKey = routeOwnerFromPlan(plan).ownerKey;
  const remembered = yield* readCredentialConvergenceFailures(store, ownerKey);
  // A selected or per-group apply executes a subset; the retained catalog databases of the same
  // owner keep their remembered failures when a corrupt record is rebuilt.
  const candidates = [
    ...new Set([
      ...[...targets.values()]
        .filter((target) => target.isCatalogCandidate())
        .map(({ service }) => service.name),
      ...retainedViews.flatMap((view) =>
        retainedIn(view)
          .filter(
            (service) =>
              service.connection !== undefined && catalogCandidate({ plan: view, service }) !== undefined,
          )
          .map((service) => service.name),
      ),
    ]),
  ];
  // Outcomes are kept as they settle, so a sibling's defect or an interruption cannot drop them.
  const settled = yield* Ref.make(new Map<ServiceName, CredentialConvergenceOutcome["outcome"]>());
  const settle =
    (service: ServiceName) =>
    <E>(exit: Exit.Exit<CredentialAttempt | undefined, E>) => {
      const kind = Exit.isSuccess(exit) ? exit.value?.kind : undefined;
      return kind === "failed" || kind === "verified"
        ? Ref.update(settled, (map) => new Map(map).set(service, kind))
        : Effect.void;
    };
  // One write per activation; an untrustworthy record is rewritten even when nothing settled.
  yield* Effect.addFinalizer(() =>
    Effect.flatMap(Ref.get(settled), (map) =>
      map.size === 0 && remembered.kind === "known"
        ? Effect.void
        : recordCredentialConvergence(
            store,
            ownerKey,
            [...map].map(([service, outcome]) => ({ service, outcome })),
            candidates,
          ),
    ),
  );
  const adminSeedRoot = paths.value.roots.userDataRoot;
  const redactor = redaction.value;
  const seedWarningEmitted = yield* Ref.make(false);
  const onAdminSeedUnavailable = (notice: AdminSeedUnavailableNotice) =>
    Ref.getAndSet(seedWarningEmitted, true).pipe(
      Effect.flatMap((emitted) => (emitted ? Effect.void : publishAdminSeedUnavailable(notice))),
    );

  let budgetMs = 0;
  for (const { connection } of targets.values()) {
    budgetMs = Math.max(budgetMs, credentialBudgetMs(connection.family));
  }
  const remaining = yield* Ref.make(budgetMs);
  const overlapping = yield* Ref.make(0);
  const attempted = new Map<
    ServiceName,
    { readonly containerId: string | undefined; readonly result: CredentialAttempt | undefined }
  >();
  // Gate results the next `finish` still has to report.
  const unreported = new Set<ServiceName>();
  const createdVolumes: VolumeCreationFact[] = [];
  // New early attempts share one active-work budget; intervening provider work does not spend it.
  const earlySlot = yield* Semaphore.make(1);
  const attempt = Effect.fnUntraced(function* (
    { service, connection: desired }: DatabaseTarget,
    phase: CredentialPhase,
  ) {
    const budgetMs = Math.min(yield* Ref.get(remaining), credentialBudgetMs(desired.family));
    const clock = yield* makeCredentialClock({
      budgetMs,
      startupBudgetMs: readinessSupervisorBudgetMs(service),
    });
    // New early attempts share one active-work budget of post-answer time, so a cold wait for a
    // sibling database cannot starve this one. Residual attempts overlap, so they charge the longest.
    const charge = Effect.flatMap(clock.chargedMs, (spent) =>
      phase.kind === "inline"
        ? Ref.update(remaining, (value) => Math.max(0, value - spent))
        : Ref.update(overlapping, (value) => Math.max(value, spent)),
    );
    return yield* boundCredentialAttempt({
      providerId: provider.id,
      clock,
      work: Effect.fnUntraced(function* (mutationEvidence) {
        const catalog =
          phase.kind === "observe-only"
            ? undefined
            : yield* settleOrdinaryFailure(catalogDatabase({ plan, service, retained })).pipe(
                Effect.map((result) => (Result.isSuccess(result) ? result.success : undefined)),
              );
        if (catalog === undefined) {
          if (phase.kind === "inline") return { kind: "unproven-build" } satisfies CredentialAttempt;
          yield* observeUnmanagedCredentials({
            plan,
            provider,
            session,
            ...(previousPlan === undefined ? {} : { previousPlan }),
            services: [{ name: service.name, state: "running" }],
          });
          return undefined;
        }
        const previous = previousPlan?.services[service.name]?.connection;
        const admission =
          phase.kind === "inline"
            ? {
                applying: {
                  containerId: phase.containerId,
                  volume: yield* coordinatedServiceVolume(plan, catalog.store),
                },
              }
            : {};
        return yield* attemptActivationCredential({
          plan,
          provider,
          session,
          service,
          desired,
          retained,
          mutationEvidence,
          clock,
          ...(previous?.family === desired.family ? { previous } : {}),
          ...admission,
          createdVolumes: [...createdVolumes, ...(yield* operationCreatedVolumes).values()],
          adminSeedRoot,
          onAdminSeedUnavailable,
        });
      }),
    }).pipe(
      Effect.provideService(StateStore, store),
      Effect.provideService(RedactionService, redactor),
      Effect.ensuring(charge),
    );
  });
  const continueHealthyDependency: HealthyContinuation = (dependency) =>
    earlySlot.withPermit(
      Effect.gen(function* () {
        const entry = attempted.get(dependency.dependency);
        let result: CredentialAttempt | undefined;
        if (entry === undefined) {
          const target = targets.get(dependency.dependency);
          if (target === undefined || !target.isCatalogCandidate()) return undefined;
          createdVolumes.push(...dependency.createdVolumes);
          result = yield* attempt(target, { kind: "inline", containerId: dependency.containerId }).pipe(
            Effect.onExit(settle(dependency.dependency)),
          );
          attempted.set(dependency.dependency, { containerId: dependency.containerId, result });
          unreported.add(dependency.dependency);
        } else {
          if (entry.containerId !== undefined && entry.containerId !== dependency.containerId)
            return credentialGateError(provider.id, dependency, {
              reason: "target-changed",
              detail: "The database container changed during this activation.",
            });
          result = entry.result;
        }
        const failure = credentialGateFailure(result);
        return failure === undefined ? undefined : credentialGateError(provider.id, dependency, failure);
      }),
    );

  /** Converges the services one apply executed and reports gate results it settled. */
  const finish = Effect.fnUntraced(function* (applied: ApplyResult, executed: AppPlanBase = plan) {
    createdVolumes.push(...(applied.createdVolumes ?? []));
    const due = [...targets.values()].filter(
      ({ service }) => executed.services[service.name] !== undefined || unreported.has(service.name),
    );
    unreported.clear();
    const credentialChanges = yield* completeActivationCredentials(
      due,
      Effect.fnUntraced(function* (target) {
        const { service } = target;
        const done = attempted.get(service.name)?.result;
        const work = credentialWorkAfterApply(target, {
          action: applied.services?.[service.name]?.action,
          previous: previousPlan?.services[service.name],
          attempted: done,
          failedBefore: failedBefore(remembered, service.name),
        });
        const result =
          work === "skip"
            ? done
            : yield* attempt(target, { kind: work === "observe" ? "observe-only" : "residual" }).pipe(
                Effect.onExit(settle(service.name)),
              );
        // A later apply's gate reuses proof and never repeats a write that may have happened. It
        // tries again after a failure that wrote nothing, whether a gate or this pass found it.
        if (result?.kind === "failed" && (result.failure.mutation ?? "none") === "none")
          attempted.delete(service.name);
        else if (work !== "skip" && result?.kind === "verified")
          attempted.set(service.name, { containerId: result.containerId, result });
        else if (work !== "skip" && result?.kind === "failed")
          attempted.set(service.name, { containerId: undefined, result });
        return result;
      }),
    );
    const spent = yield* Ref.getAndSet(overlapping, 0);
    yield* Ref.update(remaining, (value) => Math.max(0, value - spent));
    const outcomes = yield* Ref.get(settled);
    return {
      credentialChanges,
      credentialUnready: new Set(
        [...targets.values()].flatMap(({ service, connection }) =>
          connection.family === "mssql" && outcomes.get(service.name) === "failed" ? [service.name] : [],
        ),
      ),
    };
  });
  return { continueHealthyDependency, finish };
});
