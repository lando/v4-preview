import { gateId } from "@lando/container-runtime/dependency-gates";
import { parkedDependencyFinding } from "@lando/container-runtime/parking";
import { unscheduledDependencyRemediation } from "@lando/container-runtime/podman/bring-up";
import { DEPENDENCY_GATE_OPERATION } from "@lando/container-runtime/start-failure";
import { ServiceStartError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { observeServices } from "./service-observation.ts";

/**
 * A selected relaunch starts only the selected services, so each dependency they require from
 * outside the selection must already run its own process. A parked one runs Lando's holder
 * instead, and the provider's dependency gate would refuse it only after the selected services
 * stopped; this refuses first, with the error that gate raises.
 */
export const refuseParkedDependencies = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  selectedPlan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "inspect">,
) {
  const edges = Object.values(selectedPlan.services).flatMap((service) =>
    service.dependsOn.flatMap((edge) =>
      edge.required && !Object.hasOwn(selectedPlan.services, edge.service) ? [{ service, edge }] : [],
    ),
  );
  if (edges.length === 0) return;
  const observed = yield* observeServices(
    Effect.succeed(provider),
    plan,
    edges.map(({ edge }) => edge.service),
  );
  const blocked = edges.find(({ edge }) => observed.get(String(edge.service))?.parked === true);
  if (blocked === undefined) return;
  const dependency = String(blocked.edge.service);
  const gate = gateId(dependency, blocked.edge.condition);
  return yield* Effect.fail(
    new ServiceStartError({
      providerId: String(blocked.service.provider),
      operation: DEPENDENCY_GATE_OPERATION,
      service: String(blocked.service.name),
      message: `${parkedDependencyFinding(dependency)}Service ${blocked.service.name} could not start because dependency gate ${gate} was not satisfied.`,
      remediation: unscheduledDependencyRemediation(plan, dependency),
      details: { dependencyStopped: { service: dependency, gate, parked: true } },
    }),
  );
});
