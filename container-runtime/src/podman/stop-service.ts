import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError } from "@lando/sdk/errors";
import { PostServiceStopEvent, PreServiceStopEvent } from "@lando/sdk/events";
import { type AppPlanBase, type ContainerDisposition, ProviderId, type ServicePlan } from "@lando/sdk/schema";
import type { EventService } from "@lando/sdk/services";
import { type Context, DateTime, Effect } from "effect";
import type { AdoptionReceipt } from "../data-root-ownership.ts";
import type { EngineHttpApi, ProviderErrorContext } from "../engine-api.ts";
import { containerOwnershipLabels, inspectOwnedContainer } from "../native-ownership.ts";
import { serviceContainerName } from "../plan.ts";
import { bringDownContainer, retainShutdownObservations } from "../stop-container.ts";

/**
 * Brings down the container behind one planned service name, inspected with the adoption receipts so
 * a foreign container at that name is never touched, between the service stop lifecycle events.
 */
export const stopService = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  service: ServicePlan,
  options: {
    readonly containers: ContainerDisposition;
    readonly api: EngineHttpApi;
    readonly ctx: ProviderErrorContext;
    readonly eventService?: Pick<Context.Service.Shape<typeof EventService>, "publish">;
    readonly adoptionReceipts?: readonly AdoptionReceipt[];
  },
) {
  const providerId = ProviderId.make(options.ctx.providerId);
  const publish = (event: Parameters<Context.Service.Shape<typeof EventService>["publish"]>[0]) =>
    options.eventService === undefined
      ? Effect.void
      : options.eventService.publish(event).pipe(
          mapFailures(
            (cause) =>
              new ProviderInternalError({
                providerId: options.ctx.providerId,
                operation: "bringDown.event",
                message: `Failed to publish lifecycle event: ${event._tag}`,
                remediation: options.ctx.remediation,
                cause,
              }),
          ),
        );
  const fields = {
    appRef: { kind: "user" as const, id: plan.id, root: plan.root },
    serviceName: service.name,
    providerId,
  };
  yield* publish(
    PreServiceStopEvent.make({ ...fields, eventName: "pre-service-stop", timestamp: yield* DateTime.now }),
  );
  const inspected = yield* inspectOwnedContainer(
    options.api,
    {
      name: serviceContainerName(plan, service.name),
      labels: containerOwnershipLabels(plan, service.name),
      ...(options.adoptionReceipts === undefined ? {} : { receipts: options.adoptionReceipts }),
    },
    options.ctx,
  );
  const containerId = inspected?.containerId;
  const result = yield* bringDownContainer(
    {
      appId: plan.id,
      providerId,
      service: service.name,
      ...(containerId === undefined ? {} : { containerId }),
    },
    options.containers,
    {
      api: options.api,
      ctx: options.ctx,
      ...(inspected === undefined ? {} : { grace: inspected.stopGrace }),
    },
  );
  yield* publish(
    PostServiceStopEvent.make({ ...fields, eventName: "post-service-stop", timestamp: yield* DateTime.now }),
  ).pipe(mapFailures((error) => retainShutdownObservations(error, result.shutdownObservations)));
  return { ...result, ...(containerId === undefined ? {} : { containerId }) };
});
