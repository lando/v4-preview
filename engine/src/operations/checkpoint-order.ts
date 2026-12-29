import { type ScheduleOutcome, runDependencySchedule } from "@lando/container-runtime/dependency-schedule";
import {
  type ServiceStartNode,
  buildServiceStartGraph,
} from "@lando/container-runtime/service-start-schedule";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import type { AppPlanBase, ServiceName } from "@lando/sdk/schema";
import { Cause, Effect, Exit } from "effect";
import { mergeFailure } from "../lifecycle/failure-compensation.ts";
import { filteredPlan } from "./service-selection.ts";

const dependencyCycle = (edges: readonly string[]) =>
  new AppCheckpointConflictError({
    reason: "dependency-cycle",
    message: `Checkpoint holders depend on each other in a cycle: ${edges.join(", ")}.`,
    remediation: "Remove the cycle from depends_on and run `lando start` before retrying.",
  });

// Keep paths through non-holders, but not gates requested only by unrelated consumers.
const holderSchedule = (plan: AppPlanBase, services: readonly ServiceName[]) => {
  const holders = new Set(services);
  const prerequisites = new Set(holders);
  for (const name of prerequisites) {
    for (const edge of plan.services[name]?.dependsOn ?? []) prerequisites.add(edge.service);
  }
  return { holders, graph: buildServiceStartGraph(filteredPlan(plan, [...prerequisites])) };
};

export const checkpointStopOrder = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  services: readonly ServiceName[],
) {
  const missing = services.find((name) => plan.services[name]?.name !== name);
  if (missing !== undefined)
    return yield* new AppCheckpointConflictError({
      reason: "missing-holder",
      message: `The applied plan has no matching service for checkpoint holder ${missing}.`,
      remediation: "Run `lando start` to refresh the applied plan before retrying.",
    });
  const { graph, holders } = holderSchedule(plan, services);
  if (graph.edges.length === 0) return [...holders];
  const order: ServiceName[] = [];
  const schedule = yield* runDependencySchedule(graph, {
    run: ({ value }) => {
      if (value._tag === "service" && holders.has(value.service.name)) order.push(value.service.name);
      return Effect.succeed("succeeded" as const);
    },
  });
  if (schedule._tag === "Cycle") return yield* dependencyCycle(schedule.edges);
  return order.reverse();
});

/** Schedule only the attempted restarts. A stopped or unselected prerequisite stays untouched. */
export const resumeCheckpointHolders = Effect.fnUntraced(function* <E>(
  plan: AppPlanBase,
  services: readonly ServiceName[],
  run: (node: ServiceStartNode) => Effect.Effect<void, E>,
) {
  let failure: Cause.Cause<E> | undefined;
  const { graph, holders } = holderSchedule(plan, services);
  const schedule = yield* runDependencySchedule(graph, {
    run: ({ value }, blockedBy) => {
      if (blockedBy.length > 0) return Effect.succeed("blocked" as const);
      if (!holders.has(value.service.name)) return Effect.succeed("succeeded" as const);
      return Effect.exit(run(value)).pipe(
        Effect.map((exit): ScheduleOutcome => {
          if (Exit.isSuccess(exit)) return "succeeded";
          failure = failure === undefined ? exit.cause : mergeFailure(failure, exit.cause, "peer");
          // Cancellation aborts probes, never the remaining protected restart attempts.
          return value._tag === "gate" && Cause.hasInterruptsOnly(exit.cause) ? "succeeded" : "failed";
        }),
      );
    },
  });
  if (schedule._tag === "Cycle") return yield* dependencyCycle(schedule.edges);
  if (failure !== undefined) return yield* Effect.failCause(failure);
});
