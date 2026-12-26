import { ServiceNotFoundError } from "@lando/sdk/errors";
import { type AppPlanBase, ServiceName, clonedServiceParent } from "@lando/sdk/schema";
import { Effect, Graph } from "effect";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import { withGeneratedJobs } from "../planner/dependency-environments.ts";
import { mountedStoreNames } from "./mounted-stores.ts";

const uniqueRequested = (requested: ReadonlyArray<ServiceName>): ReadonlyArray<ServiceName> => [
  ...new Map(requested.map((name) => [String(name), name])).values(),
];

const chooseServiceRemediation = (available: ReadonlyArray<string>): string =>
  available.length === 0
    ? "Add a service to the Landofile, then retry with a defined service name."
    : `Choose one of: ${available.join(", ")}.`;

const unknownService = (
  plan: AppPlanBase,
  service: ServiceName,
  requested: ReadonlyArray<ServiceName>,
  available: ReadonlyArray<string>,
) =>
  new ServiceNotFoundError({
    providerId: String(plan.provider),
    operation: "selectServices",
    service: String(service),
    message: `Service ${String(service)} is not defined in ${plan.name}.`,
    details: {
      requested: requested.map(String),
      available,
    },
    remediation: chooseServiceRemediation(available),
  });

export const filteredPlan = <P extends AppPlanBase>(plan: P, orderedNames: ReadonlyArray<string>): P => {
  const services = Object.fromEntries(
    orderedNames.flatMap((name) => {
      const service = plan.services[ServiceName.make(name)];
      return service === undefined ? [] : [[service.name, service]];
    }),
  );
  const mounted = mountedStoreNames(services);
  return {
    ...plan,
    services,
    stores: plan.stores.filter((store) => mounted.has(store.name)),
    routes: plan.routes.filter((route) => orderedNames.includes(String(route.service))),
    fileSync: plan.fileSync.filter((entry) => orderedNames.includes(String(entry.session.service))),
  };
};

/** `leftovers` names containers outside the plan that the caller can also act on. */
export const validateRequested = (
  plan: AppPlanBase,
  requested: ReadonlyArray<ServiceName> | undefined,
  leftovers: ReadonlyArray<string> = [],
): Effect.Effect<ReadonlyArray<ServiceName>, ServiceNotFoundError> => {
  const unique = uniqueRequested(requested ?? []);
  const available = [...new Set([...Object.keys(plan.services), ...leftovers])];
  if (unique.some((name) => String(name).length === 0)) {
    return Effect.fail(
      new ServiceNotFoundError({
        providerId: String(plan.provider),
        operation: "selectServices",
        service: "",
        message: "Service name cannot be empty.",
        details: {
          requested: unique.map(String),
          available,
        },
        remediation: chooseServiceRemediation(available),
      }),
    );
  }
  const missing = unique.find((name) => !available.includes(name));
  return missing === undefined
    ? Effect.succeed(unique)
    : Effect.fail(unknownService(plan, missing, unique, available));
};

export const selectInfoPlan = <P extends AppPlanBase>(
  plan: P,
  requested: ReadonlyArray<ServiceName> | undefined,
  leftovers?: ReadonlyArray<string>,
): Effect.Effect<P, ServiceNotFoundError> =>
  validateRequested(plan, requested, leftovers).pipe(
    Effect.map((unique) =>
      unique.length === 0
        ? plan
        : filteredPlan(
            plan,
            Object.values(plan.services)
              .map((service) => String(service.name))
              .filter((name) => unique.some((requestedName) => String(requestedName) === name)),
          ),
    ),
  );

export const selectRestartPlan = <P extends AppPlanBase>(
  plan: P,
  requested: ReadonlyArray<ServiceName> | undefined,
): Effect.Effect<P, ServiceNotFoundError> =>
  validateRequested(plan, requested).pipe(
    Effect.map((names) =>
      names.length === 0 ? plan : filteredPlan(plan, withGeneratedJobs(plan.services, names)),
    ),
  );

export const selectRebuildPlan = <P extends AppPlanBase>(
  plan: P,
  requested: ReadonlyArray<ServiceName> | undefined,
): Effect.Effect<P, ServiceNotFoundError> =>
  validateRequested(plan, requested).pipe(Effect.map((unique) => rebuildPlanForServices(plan, unique)));

/**
 * The ordinary rebuild closure, given service names already validated against this plan. A parked
 * service brings its prerequisites but not its companions.
 */
export const rebuildPlanForServices = <P extends AppPlanBase>(
  plan: P,
  unique: ReadonlyArray<ServiceName>,
  parked: ReadonlySet<string> = new Set(),
): P => {
  if (unique.length === 0) return plan;
  const indices = new Map<string, Graph.NodeIndex>();
  const graph = Graph.directed<string, void>((mutable) => {
    for (const service of Object.values(plan.services)) {
      indices.set(String(service.name), Graph.addNode(mutable, String(service.name)));
    }
    for (const service of Object.values(plan.services)) {
      const dependent = indices.get(String(service.name));
      if (dependent === undefined) continue;
      for (const dependency of service.dependsOn) {
        const predecessor = indices.get(String(dependency.service));
        if (predecessor !== undefined) Graph.addEdge(mutable, predecessor, dependent, undefined);
      }
    }
  });
  // Dependencies and generated companions close over each other, so selecting a recorded
  // execution set again yields the same set.
  const closure = new Set<Graph.NodeIndex>();
  const queue = [...unique];
  const companions = new Map<string, ServiceName[]>();
  for (const service of Object.values(plan.services)) {
    const parent = clonedServiceParent(service);
    if (parent !== undefined) companions.set(parent, [...(companions.get(parent) ?? []), service.name]);
  }
  for (const name of queue) {
    const index = indices.get(name);
    if (index === undefined || closure.has(index)) continue;
    closure.add(index);
    if (!parked.has(name)) queue.push(...(companions.get(name) ?? []));
    // A prepare job runs only for its service, so selecting it brings that service.
    const prepared = buildPrepareJobConsumer(plan.services[name]);
    if (prepared !== undefined) queue.push(ServiceName.make(prepared));
    const service = plan.services[name];
    if (service !== undefined) queue.push(...service.dependsOn.map((entry) => entry.service));
  }
  const pending = Graph.beginMutation(graph);
  for (const index of indices.values()) {
    if (!closure.has(index)) Graph.removeNode(pending, index);
  }
  const ordered: string[] = [];
  while (Graph.nodeCount(pending) > 0) {
    const before = ordered.length;
    for (const [index, name] of Graph.entries(Graph.nodes(pending))) {
      if (Graph.inDegree(pending, index) === 0) {
        ordered.push(name);
        Graph.removeNode(pending, index);
      }
    }
    if (ordered.length === before && !Graph.isAcyclic(pending)) break;
  }
  return filteredPlan(plan, ordered);
};
