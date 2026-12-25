import { Effect, Graph } from "effect";
import { ProviderInternalError } from "../errors/index.ts";
import type { AppPlan, ServicePlan } from "../schema/index.ts";
import { TEST_PROVIDER_ID } from "./_shared.ts";

/** Services in dependency order; a cycle is a plan error the double refuses to apply. */
export const orderedServices = (
  plan: AppPlan,
): Effect.Effect<readonly ServicePlan[], ProviderInternalError> =>
  Effect.suspend(() => {
    const graph = Graph.directed<ServicePlan, null>((graph) => {
      const contents = Object.values(plan.services);
      const indices = new Map(contents.map((service) => [service.name, Graph.addNode(graph, service)]));
      for (const service of contents) {
        const consumer = indices.get(service.name);
        if (consumer === undefined) continue;
        for (const edge of service.dependsOn) {
          const dependency = indices.get(edge.service);
          if (dependency !== undefined) Graph.addEdge(graph, dependency, consumer, null);
        }
      }
    });
    return Graph.isAcyclic(graph)
      ? Effect.succeed([...Graph.values(Graph.topo(graph))])
      : Effect.fail(
          new ProviderInternalError({
            providerId: TEST_PROVIDER_ID,
            operation: "apply",
            message: "Service dependencies contain a cycle.",
            remediation: "Remove the cyclic dependency and retry.",
          }),
        );
  });
