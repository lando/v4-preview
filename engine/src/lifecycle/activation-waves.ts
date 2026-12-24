import { ProviderInternalError } from "@lando/sdk/errors";
import type { AppPlanBase, ServiceName } from "@lando/sdk/schema";
import { Effect, Graph } from "effect";
import { derivedServiceSource } from "../planner/derived-source.ts";
import { appBuildCycle, appStepBatches, appSteps } from "../services/build-app-plan.ts";

/** `to` waits for `from`, in a strictly later apply when `delay` is 1. */
type Wait = {
  readonly from: ServiceName;
  readonly to: ServiceName;
  readonly delay: 0 | 1;
  readonly reason: string;
};

/** Only a source build requires a strictly later apply. Other prerequisites may
 * share a wave, even when two services interleave steps in the same step DAG. */
export const activationWaves = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const services = Object.values(plan.services);
  const names = services.map(({ name }) => name);
  if (!services.some((service) => derivedServiceSource(service) !== undefined)) return [names];
  const steps = appSteps(plan);
  const owners = new Map(steps.map(({ step }) => [step.id, step.service]));
  const building = new Set(owners.values());
  const derived = services.flatMap((service): Wait[] => {
    const source = derivedServiceSource(service);
    const from = names.find((name) => name === source);
    return from === undefined || !building.has(from)
      ? []
      : [{ from, to: service.name, delay: 1, reason: `${service.name} waits for ${from}'s build.app steps` }];
  });
  if (derived.length === 0) return [names];
  const batches = appStepBatches(steps);
  if (batches._tag === "Cycle") return yield* appBuildCycle(plan.provider, batches.edges);
  const dependencies = services.flatMap(({ name, dependsOn }) =>
    dependsOn.filter((edge) => plan.services[edge.service] !== undefined).map((edge) => ({ name, ...edge })),
  );
  const edges = [
    ...derived,
    ...dependencies.map(
      ({ name, service }): Wait => ({
        from: service,
        to: name,
        delay: 0,
        reason: `${name} depends on ${service}`,
      }),
    ),
    ...steps.flatMap(({ step }) =>
      step.dependsOn.flatMap((id): Wait[] => {
        const from = owners.get(id);
        return from === undefined || from === step.service
          ? []
          : [{ from, to: step.service, delay: 0, reason: `build step ${step.id} depends on ${id}` }];
      }),
    ),
  ];
  // Rejects a cycle through a source build: no later wave could ever satisfy it.
  const waiting = Graph.directed<ServiceName, Wait>((graph) => {
    const nodes = new Map(names.map((name) => [name, Graph.addNode(graph, name)]));
    for (const edge of edges) {
      const from = nodes.get(edge.from);
      const to = nodes.get(edge.to);
      if (from !== undefined && to !== undefined) Graph.addEdge(graph, from, to, edge);
    }
  });
  for (const component of Graph.stronglyConnectedComponents(waiting)) {
    const cycle = names.filter((_, index) => component.includes(index));
    const involved = edges.filter(({ from, to }) => cycle.includes(from) && cycle.includes(to));
    if (!involved.some(({ delay }) => delay === 1)) continue;
    return yield* new ProviderInternalError({
      providerId: plan.provider,
      operation: "activationWaves",
      message: `Lando cannot order the start of ${cycle.join(", ")} because they wait for each other: ${[...new Set(involved.map(({ reason }) => reason))].join("; ")}.`,
      details: { edges: involved.map(({ from, to }) => `${to} -> ${from}`) },
      remediation: "Remove one of these dependencies, or define a worker without `from`, then retry.",
    });
  }

  // A completion-only job runs as late as every service that waits for it allows, including chains of jobs.
  const jobs = names.filter((name) => {
    const uses = dependencies.filter(({ service }) => service === name);
    return uses.length > 0 && uses.every(({ condition }) => condition === "service_completed_successfully");
  });
  const ranks = new Map(names.map((name) => [name, 0]));
  const rank = (name: ServiceName) => ranks.get(name) ?? 0;
  // Monotone lower bounds, finite because no source build is on a cycle.
  let changed = true;
  const raise = (name: ServiceName, next: number) => {
    if (next <= rank(name)) return;
    ranks.set(name, next);
    changed = true;
  };
  while (changed) {
    changed = false;
    for (const { from, to, delay } of edges) raise(to, rank(from) + delay);
    for (const job of jobs)
      raise(
        job,
        Math.min(...edges.filter(({ from }) => from === job).map(({ to, delay }) => rank(to) - delay)),
      );
  }
  const waves: ServiceName[][] = [];
  for (const name of names) {
    const index = rank(name);
    waves[index] ??= [];
    waves[index].push(name);
  }
  return waves;
});
