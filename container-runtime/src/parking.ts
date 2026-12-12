import { type AppPlanBase, type ServicePlan, clonedServiceParent } from "@lando/sdk/schema";
import { Result } from "effect";
import type { ProcessStage, ServiceProcessIntent } from "./command-supervision.ts";
import { CONTAINER_HELPER_PARK_EXECUTABLE, hasContainerHelperBind } from "./container-helper.ts";
import type { ContainerHealthcheck } from "./create-values.ts";
import { completionIntentServices } from "./dependency-gates.ts";
import type { PodmanComposeKnobValues } from "./podman/compose-knobs.ts";
import { ServiceLoweringError } from "./service-lowering-error.ts";

/** The holder a parked container runs; it takes no arguments. */
export const PARKED_ENTRYPOINT: ReadonlyArray<string> = [CONTAINER_HELPER_PARK_EXECUTABLE, "park"];

/** A parked holder disables the image's native healthcheck as well as the plan's. */
export const PARKED_HEALTHCHECK: ContainerHealthcheck = { Test: ["NONE"] };

/** SIGTERM, replacing authored stop knobs and the image's STOPSIGNAL, with the engines' default grace. */
export const PARKED_STOP = { signal: "SIGTERM", gracePeriodSeconds: 10 } as const;

/** Knobs a parked holder replaces: it is never restarted, and it stops on {@link PARKED_STOP}. */
export const PARKED_PROCESS_KNOBS: ReadonlyArray<keyof PodmanComposeKnobValues> = [
  "restart",
  "stop_signal",
  "stop_grace_period",
];

/** A parked service's process: before apply adds the helper bind, the plan's flag alone decides. */
export const parkedProcessIntent = (
  service: Pick<ServicePlan, "name" | "mounts">,
  stage: ProcessStage,
): Result.Result<ServiceProcessIntent, ServiceLoweringError> =>
  stage === "prepared" && !hasContainerHelperBind(service.mounts)
    ? Result.fail(
        new ServiceLoweringError({
          service: service.name,
          fragment: "parking",
          field: "parked",
          message: `Service ${service.name} is parked, but Lando's container helper is not mounted into it.`,
          remediation:
            "Apply the plan through a provider that mounts Lando's container helper, or start the service without parking it.",
        }),
      )
    : Result.succeed({ entrypoint: { source: "parked" }, command: [] });

/**
 * Why a service cannot be parked, or `undefined` when it can. A generated companion's holder would
 * pass for the running companion (a schedule sidecar would read as a live scheduler), a service
 * other services wait on to finish would never finish, and a database or versioned-data service
 * would record a new data series and skip credential convergence without its server ever running.
 */
export const parkRefusal = (
  plan: Pick<AppPlanBase, "services">,
  service: ServicePlan,
): "companion" | "completion-intent" | "database" | undefined => {
  if (clonedServiceParent(service) !== undefined) return "companion";
  if (completionIntentServices(plan).has(String(service.name))) return "completion-intent";
  if (service.connection !== undefined || service.dataVersion !== undefined) return "database";
  return undefined;
};

/** A dependency gate's finding for a parked dependency outside the schedule. */
export const parkedDependencyFinding = (dependency: string): string =>
  `Dependency ${dependency} is parked, so its own process is not running, and this operation does not start it. `;

/** The advice offered for a parkable service whose own command exits before it is ready. */
export const parkSuggestion = (service: string): string =>
  `To work in the container before its command works, for example to install what it needs, run \`lando start -s ${service} --park\`.`;
