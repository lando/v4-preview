import { unscopedFailureReason } from "@lando/sdk/command-result";
import { type AppPlanBase, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Graph } from "effect";

import {
  type ScheduleEdge,
  type ScheduleGraph,
  type ScheduleNode,
  runDependencySchedule,
} from "./dependency-schedule.ts";
import { buildServiceStartGraph, serviceStartNodeId } from "./service-start-schedule.ts";

// Stop requests are long polls; CPU count does not determine the connection budget.
export const SERVICE_STOP_CONCURRENCY = 8;

export type ServiceStopOutcome<A, E> =
  | { readonly _tag: "Stopped"; readonly service: ServicePlan; readonly value: A }
  | { readonly _tag: "Failed"; readonly service: ServicePlan; readonly error: E }
  | {
      readonly _tag: "NotAttempted";
      readonly service: ServicePlan;
      readonly by: ReadonlyArray<ServiceName>;
    };

interface ServiceStopScheduleOptions<A, E, R> {
  readonly concurrency: number;
  readonly recorded?: AppPlanBase;
  readonly stops?: PlannedServiceStops;
  readonly stop: (service: ServicePlan) => Effect.Effect<A, E, R>;
}

interface PlannedServiceStops {
  readonly graph: ScheduleGraph<ServicePlan>;
  readonly acyclic: boolean;
}

/**
 * Reverse the start graph's service edges without its gates. The record supplies only `dependsOn`
 * because it describes the running containers. Even optional start edges must order a stop.
 */
export const buildServiceStopGraph = (
  plan: AppPlanBase,
  recorded?: AppPlanBase,
): ScheduleGraph<ServicePlan> => {
  const start = buildServiceStartGraph(withRecordedDependencies(plan, recorded));
  const edges: ScheduleEdge[] = [];
  for (const node of start.nodes) {
    if (node.value._tag !== "gate") continue;
    const dependency = serviceStartNodeId(String(node.value.service.name));
    for (const edge of start.edges) {
      if (edge.predecessor !== node.id || edge.dependent === dependency) continue;
      edges.push({ predecessor: edge.dependent, dependent: dependency, required: true });
    }
  }
  const nodes = start.nodes.flatMap((node) =>
    node.value._tag === "service" ? [{ id: node.id, value: node.value.service }] : [],
  );
  return { nodes, edges };
};

const withRecordedDependencies = (plan: AppPlanBase, recorded: AppPlanBase | undefined): AppPlanBase => {
  if (recorded === undefined || recorded.id !== plan.id || recorded.root !== plan.root) return plan;
  const services: AppPlanBase["services"] = Object.fromEntries(
    Object.entries(plan.services).map(([name, service]) => {
      const recordedService = Object.hasOwn(recorded.services, name)
        ? recorded.services[ServiceName.make(name)]
        : undefined;
      return [
        name,
        recordedService === undefined ? service : { ...service, dependsOn: recordedService.dependsOn },
      ];
    }),
  );
  return { ...plan, services };
};

const serviceStopGraphIsAcyclic = (graph: ScheduleGraph<ServicePlan>): boolean =>
  Graph.isAcyclic(
    Graph.directed<ScheduleNode<ServicePlan>, ScheduleEdge>((mutable) => {
      const index = new Map<string, Graph.NodeIndex>();
      for (const node of graph.nodes) {
        if (index.has(node.id)) continue;
        index.set(node.id, Graph.addNode(mutable, node));
      }
      for (const edge of graph.edges) {
        const predecessor = index.get(edge.predecessor);
        const dependent = index.get(edge.dependent);
        if (predecessor !== undefined && dependent !== undefined)
          Graph.addEdge(mutable, predecessor, dependent, edge);
      }
    }),
  );

export const planServiceStops = (plan: AppPlanBase, recorded?: AppPlanBase): PlannedServiceStops => {
  const graph = buildServiceStopGraph(plan, recorded);
  return { graph, acyclic: serviceStopGraphIsAcyclic(graph) };
};

/**
 * Returns outcomes in reverse plan order, not completion order. Dependencies wait for a successful
 * stop operation, not exit evidence. Only an ordinary typed failure becomes a service outcome.
 * Cycles use the legacy serial, fail-fast order.
 */
export const runServiceStopSchedule = Effect.fn("RuntimeProvider.stopSchedule")(function* <A, E, R>(
  plan: AppPlanBase,
  options: ServiceStopScheduleOptions<A, E, R>,
): Effect.fn.Return<ReadonlyArray<ServiceStopOutcome<A, E>>, E, R> {
  const stops = options.stops ?? planServiceStops(plan, options.recorded);
  const reversePlanOrder = Object.values(plan.services).reverse();
  const outcomes = new Map<string, ServiceStopOutcome<A, E>>();
  const serviceById = new Map(stops.graph.nodes.map((node) => [node.id, node.value.name]));

  const serial = () =>
    Effect.gen(function* () {
      let failed: ServiceName | undefined;
      for (const service of reversePlanOrder) {
        if (failed !== undefined) {
          outcomes.set(String(service.name), {
            _tag: "NotAttempted",
            service,
            by: [failed],
          });
          continue;
        }
        const outcome = yield* settleStop(service, options.stop);
        outcomes.set(String(service.name), outcome);
        if (outcome._tag !== "Stopped") failed = service.name;
      }
    });

  if (!stops.acyclic) {
    yield* serial();
  } else {
    const settled = yield* runDependencySchedule(stops.graph, {
      concurrency: options.concurrency,
      run: (node, blockedBy) => {
        if (blockedBy.length > 0) {
          const by = blockedBy.flatMap((id) => {
            const name = serviceById.get(id);
            return name === undefined ? [] : [name];
          });
          outcomes.set(String(node.value.name), {
            _tag: "NotAttempted",
            service: node.value,
            by: [...new Set(by)],
          });
          return Effect.succeed("blocked" as const);
        }
        return settleStop(node.value, options.stop).pipe(
          Effect.map((outcome) => {
            outcomes.set(String(node.value.name), outcome);
            return outcome._tag === "Stopped" ? ("succeeded" as const) : ("failed" as const);
          }),
        );
      },
    });
    // A second walk could re-issue stops if preflight and scheduling ever disagree.
    if (settled._tag === "Cycle")
      return yield* Effect.die(
        new Error("Service stop scheduling found a cycle after the preflight proved the graph acyclic."),
      );
  }

  return reversePlanOrder.flatMap((service) => {
    const outcome = outcomes.get(String(service.name));
    return outcome === undefined ? [] : [outcome];
  });
});

const settleStop = <A, E, R>(
  service: ServicePlan,
  stop: (service: ServicePlan) => Effect.Effect<A, E, R>,
): Effect.Effect<ServiceStopOutcome<A, E>, E, R> =>
  Effect.exit(stop(service)).pipe(
    Effect.flatMap((exit): Effect.Effect<ServiceStopOutcome<A, E>, E> => {
      if (Exit.isSuccess(exit))
        return Effect.succeed<ServiceStopOutcome<A, E>>({
          _tag: "Stopped",
          service,
          value: exit.value,
        });
      const reason = unscopedFailureReason(exit.cause);
      return reason !== undefined && Cause.isFailReason(reason)
        ? Effect.succeed<ServiceStopOutcome<A, E>>({ _tag: "Failed", service, error: reason.error })
        : Effect.failCause(exit.cause);
    }),
  );
