import { isProviderError, redactProviderError } from "@lando/redaction/provider-error";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures, raceJoined, unscopedFailureReason } from "@lando/sdk/command-result";
import {
  type ExecutionPolicyError,
  type ExecutionSessionClosedError,
  ServiceExecError,
  type ServiceStartError,
} from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DependencyPlan,
  type HealthcheckPlan,
  type ServiceDependencyCondition,
  type ServiceName,
  type ServicePlan,
  effectiveReadiness,
  probeTargetError,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { ProviderError } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";

import { gateId, gateNodeId } from "./dependency-gates.ts";
import { type ScheduleEdge, type ScheduleGraph, runDependencySchedule } from "./dependency-schedule.ts";
import { isReadinessRefusal, maskProbeDefects } from "./healthcheck-attempt.ts";
import { boundHealthcheckAttempt, runHealthcheckPhases } from "./healthcheck-probe.ts";

export type DependencyExit = {
  readonly containerId: string;
  readonly since?: string;
  readonly restartCount?: number;
  /** Exit code of the previous observed run, when the watcher saw it before re-arming. */
  readonly previousExitCode?: number;
} & (
  | { readonly status: "exited"; readonly exitCode?: number }
  | { readonly status: "dead"; readonly exitCode?: never }
);

export type DependencyUnavailableReason = "missing" | "replaced" | "unverified";

export type HostProbeObservation =
  | {
      readonly _tag: "Retry";
      readonly timedOut?: true;
      readonly dependencyUnavailable?: { readonly reason: DependencyUnavailableReason };
    }
  | { readonly _tag: "Running" }
  | { readonly _tag: "Terminal"; readonly exit: DependencyExit };

export type DependencyWatchResult =
  | { readonly _tag: "Terminal"; readonly exit: DependencyExit }
  | { readonly _tag: "Disarmed"; readonly reason?: DependencyUnavailableReason };

export type CompletionWaitResult =
  | { readonly dependencyExit: DependencyExit }
  | { readonly dependencyUnavailable: { readonly reason: DependencyUnavailableReason } };

/**
 * A `depends_on` target outside the scheduled plan, as observed read-only. `Unplanned` means the
 * whole plan names no such service, so the edge is ignored.
 */
export type UnscheduledDependency =
  | { readonly _tag: "Running"; readonly service: ServicePlan }
  | { readonly _tag: "Exited"; readonly service: ServicePlan; readonly exit: DependencyExit }
  /** Running Lando's holder in place of its own process; it satisfies only a parked dependent. */
  | { readonly _tag: "Parked" }
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Unplanned" };

export interface ScheduledStart<E = never> {
  readonly changed: boolean;
  /** The service did not start because `admit` reported a failed required gate. */
  readonly gateBlocked?: true;
  readonly terminalExit?: DependencyExit;
  readonly dependencyUnavailable?: { readonly reason: DependencyUnavailableReason };
  readonly continuationFailure?: {
    readonly dependency: ServiceName;
    readonly error: ServiceStartError;
  };
  readonly continuationCause?: Cause.Cause<E | ProviderError>;
}

/**
 * Provider-side realization of `depends_on` conditions.
 *
 * Services are started behind synthetic gate nodes rather than in whatever order
 * `Object.values(plan.services)` happens to yield. A gate is satisfied by the
 * dependency reaching the state its condition names; optionality lives on the
 * EDGE, so one shared gate can block a required dependent while an optional
 * dependent proceeds past the same failure.
 */
export type ServiceStartNode =
  | { readonly _tag: "service"; readonly service: ServicePlan }
  | {
      readonly _tag: "gate";
      readonly service: ServicePlan;
      readonly condition: ServiceDependencyCondition;
    };

export interface BlockedService {
  readonly service: string;
  readonly unmetGate: string;
  readonly dependency: string;
  readonly lastExitCode?: number;
  readonly timedOut?: boolean;
  readonly lastError?: string;
  readonly dependencyExit?: DependencyExit;
  readonly dependencyUnavailable?: { readonly reason: DependencyUnavailableReason };
  /** The dependency is outside the schedule and not running, so the gate had nothing to probe. */
  readonly dependencyStopped?: true;
  /** With `dependencyStopped`: the dependency's container is up, but parked. */
  readonly dependencyParked?: true;
  readonly continuationError?: ServiceStartError;
}

export type ServiceStartResult =
  | { readonly _tag: "Cycle"; readonly edges: ReadonlyArray<string> }
  | {
      readonly _tag: "Settled";
      readonly changed: boolean;
      readonly blocked: ReadonlyArray<BlockedService>;
    };

/**
 * The verdict of a service's `service_healthy` gates, evaluated when the service is
 * about to start. `greenDependencies` lists healthy edges passed in this activation.
 */
export type StartAdmission =
  | { readonly _tag: "Admitted"; readonly greenDependencies: ReadonlyArray<DependencyPlan> }
  | { readonly _tag: "Blocked" };

export interface ServiceStartHandlers<E, R> {
  readonly redactor?: Redactor;
  readonly redactProbeError?: (error: unknown) => string;
  /**
   * Brings one service up. Only optional-only start failures are tolerated.
   *
   * A handler that is about to start or recreate the service yields `admit` first and
   * returns `{ gateBlocked: true }` without starting when it reports `Blocked`. A
   * handler that keeps a running service never yields it, so no `service_healthy`
   * gate probe runs for a service that does not start. Each gate is probed at most
   * once per schedule and its verdict is shared by every dependent that admits on it.
   */
  readonly startService: (
    service: ServicePlan,
    admit: Effect.Effect<StartAdmission, E | ReadinessError, R>,
  ) => Effect.Effect<ScheduledStart<E>, E | ReadinessError, R>;
  /** Runs one healthcheck attempt at its declared execution target. */
  readonly execHealthcheck: (
    service: ServicePlan,
    probe: HealthcheckPlan,
  ) => Effect.Effect<{ readonly exitCode: number; readonly stderr?: string }, unknown, R>;
  readonly checkHostProbeGreen?: (service: ServicePlan) => Effect.Effect<HostProbeObservation, E, R>;
  /**
   * Arms one exit wait after start is acknowledged. Terminal ends the healthy gate;
   * Disarmed rejoins the original probe loop without re-arming.
   */
  readonly watchDependencyExit?: (service: ServicePlan) => Effect.Effect<DependencyWatchResult, E, R>;
  /** Waits for a one-shot service and returns verified exit evidence. */
  readonly waitForExit: (service: ServicePlan) => Effect.Effect<CompletionWaitResult, E, R>;
  /** Every service this activation starts, when it needs more applies than this one. */
  readonly activationPlan?: AppPlanBase;
  /**
   * Observes a `depends_on` target outside the scheduled plan without changing it. A running
   * target is probed like a scheduled one. A dependency an earlier apply started also reports a
   * stopped container, so its exit can be verified. Without this handler other outside edges are
   * ignored.
   */
  readonly observeUnscheduledDependency?: (
    service: ServiceName,
  ) => Effect.Effect<UnscheduledDependency, E | ProviderError, R>;
}

/** The schedule node id that starts `service`. */
export const serviceStartNodeId = (service: string): string => `svc:${service}`;

export const buildServiceStartGraph = (plan: AppPlanBase): ScheduleGraph<ServiceStartNode> => {
  const services = Object.values(plan.services).sort((left, right) =>
    String(left.name).localeCompare(String(right.name)),
  );
  const byName = new Map(services.map((service) => [String(service.name), service]));
  const nodes: Array<{ readonly id: string; readonly value: ServiceStartNode }> = services.map((service) => ({
    id: serviceStartNodeId(String(service.name)),
    value: { _tag: "service", service },
  }));
  const gates = new Map<string, ServiceStartNode>();
  const edges: Array<ScheduleEdge> = [];

  for (const dependent of services) {
    for (const dependency of dependent.dependsOn) {
      const target = byName.get(String(dependency.service));
      if (target === undefined) continue;
      const id = gateNodeId(String(target.name), dependency.condition);
      if (!gates.has(id)) {
        gates.set(id, { _tag: "gate", service: target, condition: dependency.condition });
        edges.push({
          predecessor: serviceStartNodeId(String(target.name)),
          dependent: id,
          required: true,
        });
      }
      edges.push({
        predecessor: id,
        dependent: serviceStartNodeId(String(dependent.name)),
        required: dependency.required,
      });
    }
  }

  return {
    nodes: [...nodes, ...[...gates.entries()].map(([id, value]) => ({ id, value }))],
    edges,
  };
};

interface GateProbeResult {
  readonly ok: boolean;
  readonly lastExitCode?: number;
  readonly timedOut?: boolean;
  readonly lastError?: string;
  readonly dependencyExit?: DependencyExit;
  readonly dependencyUnavailable?: { readonly reason: DependencyUnavailableReason };
  readonly dependencyStopped?: true;
  readonly dependencyParked?: true;
}

const completionGateResult = (result: CompletionWaitResult): GateProbeResult => {
  if ("dependencyUnavailable" in result) {
    return { ok: false, dependencyUnavailable: result.dependencyUnavailable };
  }
  const exit = result.dependencyExit;
  return {
    ok: exit.status === "exited" && exit.exitCode === 0,
    dependencyExit: exit,
  };
};

type ReadinessError = ProviderError | ExecutionPolicyError | ExecutionSessionClosedError;

type Attempt =
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Retry" } & Omit<GateProbeResult, "ok" | "dependencyExit">);

class HostDependencyExited {
  constructor(readonly exit: DependencyExit) {}
}

const probeHealthy = Effect.fnUntraced(function* <E, R>(
  service: ServicePlan,
  handlers: ServiceStartHandlers<E, R>,
): Effect.fn.Return<GateProbeResult, E | ReadinessError, R> {
  const healthcheck = effectiveReadiness(service);
  if (healthcheck === undefined || healthcheck.kind === "none") return { ok: false };

  const command = Effect.gen(function* (): Effect.fn.Return<Attempt, ReadinessError, R> {
    const result = yield* Effect.exit(handlers.execHealthcheck(service, healthcheck));
    if (Exit.isSuccess(result)) {
      return result.value.exitCode === 0
        ? { _tag: "Ready" }
        : {
            _tag: "Retry",
            lastExitCode: result.value.exitCode,
            ...(result.value.stderr
              ? {
                  lastError: (
                    handlers.redactProbeError?.(result.value.stderr) ?? "Readiness command failed."
                  ).slice(0, 2048),
                }
              : {}),
          };
    }
    const failure = unscopedFailureReason(result.cause);
    if (failure?._tag === "Fail" && isReadinessRefusal(failure.error)) return yield* failure.error;
    if (failure?._tag !== "Fail") {
      const redactor = handlers.redactor ?? createStandaloneRedactor("secrets");
      return yield* Effect.failCause(maskProbeDefects(result.cause, "Readiness command defect.")).pipe(
        mapFailures((error) =>
          isReadinessRefusal(error)
            ? error
            : isProviderError(error)
              ? redactProviderError(error, redactor, { cause: "omit" })
              : new ServiceExecError({
                  providerId: service.provider,
                  service: String(service.name),
                  operation: "readiness",
                  message: "Readiness command failed while settling the attempt.",
                  remediation: "Run `lando doctor` to check the runtime provider.",
                }),
        ),
      );
    }
    return {
      _tag: "Retry",
      lastError: (
        handlers.redactProbeError?.(failure.error) ?? "Readiness attempt infrastructure failure."
      ).slice(0, 2048),
    };
  });
  const attempt = Effect.gen(function* (): Effect.fn.Return<
    Attempt,
    E | ReadinessError | HostDependencyExited,
    R
  > {
    const checked = yield* boundHealthcheckAttempt(healthcheck, command);
    if (checked._tag === "TimedOut") return { _tag: "Retry", timedOut: true };
    if (checked.value._tag === "Retry" || healthcheck.executionTarget !== "host") return checked.value;
    const observation = yield* handlers.checkHostProbeGreen?.(service) ??
      Effect.succeed({ _tag: "Retry" as const });
    switch (observation._tag) {
      case "Terminal":
        return yield* Effect.fail(new HostDependencyExited(observation.exit));
      case "Running":
        return { _tag: "Ready" };
      case "Retry":
        return observation;
    }
  });

  const runProbeLoop = runHealthcheckPhases(
    { id: `service-start-health:${String(service.name)}`, plan: healthcheck },
    attempt,
    (value) => value._tag === "Ready",
  ).pipe(
    Effect.map(({ result, last }): GateProbeResult => {
      if (last?.value._tag !== "Retry") return { ok: result.outcome === "green" };
      const { _tag, ...evidence } = last.value;
      return { ok: false, ...evidence };
    }),
    Effect.catchCause((cause) => {
      const [reason] = cause.reasons;
      if (
        cause.reasons.length === 1 &&
        reason !== undefined &&
        Cause.isFailReason(reason) &&
        reason.error instanceof HostDependencyExited
      )
        return Effect.succeed<GateProbeResult>({ ok: false, dependencyExit: reason.error.exit });
      return Effect.failCause(cause).pipe(
        mapFailures((error) =>
          error instanceof HostDependencyExited
            ? new ServiceExecError({
                providerId: service.provider,
                service: String(service.name),
                operation: "readiness",
                message: "The readiness probe could not settle.",
                remediation: "Run `lando doctor` to check the runtime provider.",
              })
            : error,
        ),
      );
    }),
  );

  const watch = handlers.watchDependencyExit;
  if (watch === undefined) return yield* runProbeLoop;

  type RaceSide =
    | { readonly _tag: "Probe"; readonly gate: GateProbeResult }
    | { readonly _tag: "Watch"; readonly exit: DependencyExit };

  // Disarm keeps the watcher fiber alive until the probe cancels it, so the original
  // probe loop keeps its remaining budget and is never restarted or re-armed.
  let unavailable: DependencyUnavailableReason | undefined;
  const raced = yield* raceJoined(
    runProbeLoop.pipe(Effect.map((gate): RaceSide => ({ _tag: "Probe", gate }))),
    watch(service).pipe(
      Effect.flatMap((value) => {
        if (value._tag === "Terminal") return Effect.succeed({ _tag: "Watch" as const, exit: value.exit });
        unavailable = value.reason;
        return Effect.never;
      }),
    ),
    (winner, peer) => (peer._tag === "Watch" ? peer : winner),
  );

  if (raced._tag === "Watch") return { ok: false, dependencyExit: raced.exit };
  if (raced.gate.ok || raced.gate.dependencyExit !== undefined || unavailable === undefined)
    return raced.gate;
  return {
    ...raced.gate,
    dependencyUnavailable: raced.gate.dependencyUnavailable ?? { reason: unavailable },
  };
});

export const runServiceStartSchedule = Effect.fn("RuntimeProvider.startSchedule")(function* <E, R>(
  plan: AppPlanBase,
  handlers: ServiceStartHandlers<E, R>,
): Effect.fn.Return<ServiceStartResult, E | ReadinessError, R> {
  for (const service of Object.values(plan.services)) {
    for (const role of ["healthcheck", "readiness"] as const) {
      const probe = service[role];
      if (probe === undefined) continue;
      const invalid = probeTargetError(probe, service.name, role);
      if (invalid !== undefined) return yield* Effect.fail(invalid);
    }
  }
  const graph = buildServiceStartGraph(plan);
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node.value]));
  const consumers = Object.values((handlers.activationPlan ?? plan).services).flatMap(
    ({ dependsOn }) => dependsOn,
  );
  const requiredServices = new Set(consumers.filter((edge) => edge.required).map((edge) => edge.service));
  const optionalOnlyServices = new Set(
    consumers.map((edge) => edge.service).filter((service) => !requiredServices.has(service)),
  );
  const blocked: Array<BlockedService> = [];
  const gateOutcomes = new Map<string, GateProbeResult>();
  const healthyGates = new Map<string, Effect.Effect<GateProbeResult, E | ReadinessError, R>>();
  const startFailures = new Map<string, Omit<GateProbeResult, "ok">>();
  const admissionFailures = new Set<string>();
  const unscheduledGates = new Map<string, Effect.Effect<GateProbeResult, E | ReadinessError, R>>();
  let changed = false;

  const recordGateOutcome = (nodeId: string, result: GateProbeResult): "succeeded" | "failed" => {
    gateOutcomes.set(nodeId, result);
    return result.ok ? "succeeded" : "failed";
  };

  // Never starts, stops, or recreates the target; probed at most once per gate, like scheduled gates.
  const unscheduledGate = Effect.fnUntraced(function* (edge: DependencyPlan) {
    const observe = handlers.observeUnscheduledDependency;
    const earlier = handlers.activationPlan?.services[edge.service];
    if (earlier === undefined && edge.condition === "service_completed_successfully") return undefined;
    if (earlier !== undefined && edge.condition === "service_started")
      return Effect.succeed<GateProbeResult>({
        ok: true,
        ...(earlier.parked === true ? { dependencyParked: true } : {}),
      });
    if (observe === undefined)
      return earlier !== undefined
        ? Effect.succeed<GateProbeResult>({ ok: false, dependencyUnavailable: { reason: "unverified" } })
        : undefined;
    const condition = edge.condition;
    const id = gateNodeId(String(edge.service), condition);
    const known = unscheduledGates.get(id);
    if (known !== undefined) return known;
    const gate = yield* Effect.cached(
      Effect.flatMap(
        observe(edge.service),
        (target): Effect.Effect<GateProbeResult, E | ReadinessError, R> => {
          switch (target._tag) {
            case "Unplanned":
              return Effect.succeed({ ok: true });
            case "Parked":
              return Effect.succeed({ ok: true, dependencyParked: true });
            case "Stopped":
              return Effect.succeed(
                earlier === undefined
                  ? { ok: false, dependencyStopped: true }
                  : { ok: false, dependencyUnavailable: { reason: "missing" } },
              );
            case "Exited":
              return condition === "service_completed_successfully"
                ? handlers.waitForExit(target.service).pipe(Effect.map(completionGateResult))
                : Effect.succeed({ ok: false, dependencyExit: target.exit });
            case "Running":
              if (condition === "service_completed_successfully")
                return handlers.waitForExit(target.service).pipe(Effect.map(completionGateResult));
              return condition === "service_healthy"
                ? probeHealthy(target.service, handlers)
                : Effect.succeed({ ok: true });
          }
        },
      ),
    );
    unscheduledGates.set(id, gate);
    return gate;
  });

  const admit = (nodeId: string, dependent: ServicePlan) =>
    Effect.gen(function* (): Effect.fn.Return<StartAdmission, E | ReadinessError, R> {
      const greenDependencies: DependencyPlan[] = [];
      for (const edge of dependent.dependsOn) {
        const scheduled = Object.hasOwn(plan.services, edge.service);
        const gate = !scheduled
          ? yield* unscheduledGate(edge)
          : edge.condition === "service_healthy"
            ? healthyGates.get(gateNodeId(String(edge.service), edge.condition))
            : undefined;
        if (gate === undefined) continue;
        const result = yield* gate;
        // A parked holder stands in for a dependency only for another parked service.
        const { ok, ...outcome } =
          result.dependencyParked === true && dependent.parked !== true
            ? { ok: false, dependencyStopped: true as const, dependencyParked: true as const }
            : result;
        if (
          ok &&
          edge.condition === "service_healthy" &&
          !outcome.dependencyParked &&
          (scheduled || handlers.activationPlan?.services[edge.service] !== undefined)
        )
          greenDependencies.push(edge);
        else if (!ok && edge.required) {
          blocked.push({
            service: String(dependent.name),
            unmetGate: gateId(String(edge.service), edge.condition),
            dependency: String(edge.service),
            ...outcome,
          });
          return { _tag: "Blocked" };
        }
      }
      return { _tag: "Admitted", greenDependencies };
    }).pipe(Effect.onError(() => Effect.sync(() => admissionFailures.add(nodeId))));

  const settled = yield* runDependencySchedule(graph, {
    concurrency: 1,
    run: (node, blockedBy) => {
      const value = node.value;
      const [unmetGate] = blockedBy;
      if (unmetGate !== undefined) {
        if (value._tag === "gate") {
          const evidence = startFailures.get(unmetGate);
          if (evidence !== undefined)
            return Effect.succeed(recordGateOutcome(node.id, { ok: false, ...evidence }));
        }
        if (value._tag === "service") {
          const unmet = nodeById.get(unmetGate);
          const dependency = unmet?._tag === "gate" ? String(unmet.service.name) : unmetGate;
          const { ok: _ok, ...outcome } = gateOutcomes.get(unmetGate) ?? {};
          blocked.push({
            service: String(value.service.name),
            unmetGate:
              unmet?._tag === "gate" ? gateId(String(unmet.service.name), unmet.condition) : unmetGate,
            dependency,
            ...outcome,
          });
        }
        return Effect.succeed("blocked" as const);
      }
      if (value._tag === "service") {
        const start = handlers.startService(value.service, admit(node.id, value.service));
        // A gate failure is the dependency's, never this service's own start failure.
        const started = optionalOnlyServices.has(value.service.name)
          ? start.pipe(
              Effect.catchCause((cause) => {
                const reason = unscopedFailureReason(cause);
                return reason?._tag === "Fail" &&
                  !admissionFailures.has(node.id) &&
                  !isReadinessRefusal(reason.error)
                  ? Effect.succeed(undefined)
                  : Effect.failCause(cause);
              }),
            )
          : start;
        return started.pipe(
          Effect.flatMap((result) => {
            if (result === undefined) return Effect.succeed("failed" as const);
            if (result.continuationCause !== undefined) return Effect.failCause(result.continuationCause);
            if (result.gateBlocked === true) return Effect.succeed("blocked" as const);
            changed = changed || result.changed;
            if (result.continuationFailure !== undefined) {
              const { dependency, error } = result.continuationFailure;
              blocked.push({
                service: value.service.name,
                dependency,
                unmetGate: gateId(dependency, "service_healthy"),
                continuationError: error,
              });
              return Effect.succeed("failed" as const);
            }
            if (result.terminalExit !== undefined || result.dependencyUnavailable !== undefined) {
              startFailures.set(node.id, {
                ...(result.terminalExit === undefined ? {} : { dependencyExit: result.terminalExit }),
                ...(result.dependencyUnavailable === undefined
                  ? {}
                  : { dependencyUnavailable: result.dependencyUnavailable }),
              });
              return Effect.succeed("failed" as const);
            }
            return Effect.succeed("succeeded" as const);
          }),
        );
      }
      switch (value.condition) {
        case "service_started":
          return Effect.succeed("succeeded" as const);
        case "service_healthy":
          // Probed lazily by the first dependent that actually starts (see `admit`).
          return Effect.cached(probeHealthy(value.service, handlers)).pipe(
            Effect.map((gate) => {
              healthyGates.set(node.id, gate);
              return "succeeded" as const;
            }),
          );
        case "service_completed_successfully":
          // Provider errors propagate; optional edges forgive gate verdicts only.
          return handlers
            .waitForExit(value.service)
            .pipe(Effect.map((result) => recordGateOutcome(node.id, completionGateResult(result))));
      }
    },
  });

  if (settled._tag === "Cycle") return { _tag: "Cycle", edges: settled.edges };
  return { _tag: "Settled", changed, blocked };
});
