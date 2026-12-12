import { mapFailures } from "@lando/sdk/command-result";
import type { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AppId,
  type AppPlanBase,
  type ContainerBringDownReceipt,
  type ContainerDisposition,
  ProviderId,
  ServiceName,
  type ServiceShutdownObservation,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import type { AdoptionReceipt } from "../data-root-ownership.ts";
import type { EngineHttpApi, ProviderErrorContext } from "../engine-api.ts";
import { APP_LABEL, SERVICE_LABEL } from "../labels.ts";
import { ownsServiceContainer } from "../native-ownership.ts";
import { serviceContainerName } from "../plan.ts";
import { bringDownContainer, retainShutdownObservations } from "../stop-container.ts";
import { listLabeledContainerRows } from "./discover.ts";

/** One Lando-labeled container from the engine list endpoint, with native names. */
export type LabeledServiceContainer = {
  readonly id: string;
  readonly names: ReadonlyArray<string>;
  readonly labels: Readonly<Record<string, string>>;
};

/** A planned-service container whose native name is not the current planned name. */
export type StaleServiceContainer = {
  readonly containerId: string;
  readonly service: string;
  readonly name: string;
};

const stripName = (name: string): string => name.replace(/^\//u, "");

/** Lists this app's labeled containers in one call, keeping `Names` for stale-name selection. */
export const listLabeledServiceContainers = (
  api: EngineHttpApi | undefined,
  ctx: ProviderErrorContext,
  appId: string,
): Effect.Effect<ReadonlyArray<LabeledServiceContainer>, ProviderInternalError | ProviderUnavailableError> =>
  listLabeledContainerRows(api, ctx, [`${APP_LABEL}=${appId}`]).pipe(
    Effect.map((containers) =>
      containers.flatMap((container): ReadonlyArray<LabeledServiceContainer> => {
        if (container.Id.length === 0) return [];
        const labels = container.Labels ?? {};
        if (labels[APP_LABEL] === undefined) return [];
        return [
          {
            id: container.Id,
            names: (container.Names ?? []).map(stripName).filter((name) => name.length > 0),
            labels,
          },
        ];
      }),
    ),
  );

/**
 * Selects containers owned by this plan's services whose native name is not the current
 * serviceContainerName. Excludes role-labeled helpers and foreign ownership.
 */
export const selectStaleServiceContainers = (
  plan: AppPlanBase,
  providerId: string,
  containers: ReadonlyArray<LabeledServiceContainer>,
  receipts: readonly AdoptionReceipt[] = [],
): ReadonlyArray<StaleServiceContainer> => {
  const ownershipPlan = { ...plan, provider: ProviderId.make(providerId) };
  const planned = new Map(
    Object.values(plan.services).map((service) => [
      String(service.name),
      serviceContainerName(plan, service.name),
    ]),
  );
  const selected: StaleServiceContainer[] = [];
  for (const container of containers) {
    const labels = container.labels;
    const service = labels[SERVICE_LABEL];
    if (service === undefined) continue;
    const names = container.names.map(stripName).filter((name) => name.length > 0);
    const name = names[0];
    if (name === undefined) continue;
    if (
      !ownsServiceContainer(
        ownershipPlan,
        {
          containerId: container.id,
          nativeName: name,
          service,
          labels,
        },
        receipts,
      )
    )
      continue;
    const expected = planned.get(service);
    if (expected === undefined) continue;
    if (names.includes(expected)) continue;
    selected.push({
      containerId: container.id,
      service,
      name,
    });
  }
  return selected;
};

/**
 * Brings down each stale container by id: `stop` keeps it, `remove` deletes it with force=true&v=true
 * so only anonymous volumes attached to that container go too. Returns one receipt per container and
 * the shutdown facts observed, so a teardown receipt keeps them.
 */
export const bringDownStaleServiceContainers = Effect.fn("RuntimeProvider.bringDownStaleServiceContainers")(
  function* (
    api: EngineHttpApi,
    ctx: ProviderErrorContext,
    plan: AppPlanBase,
    stale: {
      readonly containers: ReadonlyArray<StaleServiceContainer>;
      readonly disposition: ContainerDisposition;
    },
  ): Effect.fn.Return<
    {
      readonly changed: boolean;
      readonly receipts: ReadonlyArray<ContainerBringDownReceipt>;
      readonly shutdownObservations: ReadonlyArray<ServiceShutdownObservation>;
    },
    ProviderInternalError | ProviderUnavailableError
  > {
    const providerId = ProviderId.make(ctx.providerId);
    let changed = false;
    const receipts: ContainerBringDownReceipt[] = [];
    const shutdownObservations: ServiceShutdownObservation[] = [];
    for (const container of stale.containers) {
      const service = ServiceName.make(container.service);
      const result = yield* bringDownContainer(
        { appId: AppId.make(plan.id), providerId, service, containerId: container.containerId },
        stale.disposition,
        { api, ctx },
      ).pipe(mapFailures((error) => retainShutdownObservations(error, shutdownObservations)));
      changed = changed || result.changed;
      const { changed: _, shutdownObservations: observed, ...receipt } = result;
      receipts.push({ service, containerId: container.containerId, ...receipt });
      shutdownObservations.push(...observed);
    }
    return { changed, receipts, shutdownObservations };
  },
);
