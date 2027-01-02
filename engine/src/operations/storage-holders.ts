import { adoptionReceiptsFromSummary, ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import type { StorageListResult } from "@lando/sdk/app";
import { type AppPlanBase, LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import {
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { ownedContainers } from "./owned-containers.ts";

export type StorageOwner = {
  readonly plan: AppPlanBase;
  readonly superseded: readonly AppPlanBase[];
  readonly provider: RuntimeProviderShape;
};
type Holder = Effect.Success<ReturnType<RuntimeProviderShape["volumeHolders"]>>[number];
type Usage = Extract<StorageListResult["unused"], { observed: true }>["volumes"][number]["usage"];

/** Names are for display; only exact native IDs join a mount to an owned service observation. */
export const classifyStorageHolders = Effect.fnUntraced(function* (
  owner: StorageOwner,
  holders: readonly Holder[],
) {
  const [first, ...rest] = holders.map(({ name }) => name);
  const leftovers = new Map<string, ServiceRuntimeInfo>();
  if (first === undefined) return { usage: { kind: "unheld" } as const, leftovers };
  const names: [string, ...string[]] = [first, ...rest];
  const ordinary = new Set(holders.filter(({ helper }) => !helper).map(({ id }) => id));
  if (ordinary.size === 0) return { usage: { kind: "helpers", holders: names } as const, leftovers };

  const { provider, plan } = owner;
  const registry = yield* RuntimeProviderRegistry;
  const appHolders = new Set<string>();
  for (const realization of [plan, ...owner.superseded]) {
    const matches = ownedContainers(
      realization,
      yield* provider.list({ app: realization.id, includeUnplanned: true }),
    ).filter(({ containerId }) => containerId !== undefined && ordinary.has(containerId));
    const receipts =
      realization.identity?.dataRoot !== undefined &&
      matches.some(({ labels }) => labels?.[LANDO_DATA_ROOT_LABEL] === undefined) &&
      registry.resourceOwnership
        ? yield* adoptionReceiptsFromSummary(
            yield* registry.resourceOwnership(plan.provider, plan.root),
            provider,
          )
        : [];
    for (const observed of matches) {
      const id = observed.containerId;
      if (id === undefined || !ownsServiceContainer(realization, observed, receipts)) continue;
      appHolders.add(id);
      if (realization.id === plan.id && !Object.hasOwn(plan.services, observed.service))
        leftovers.set(id, observed);
    }
  }
  const [head, ...tail] = Array.from(leftovers, ([container, { service }]) => ({ container, service })).sort(
    (a, b) => (a.container < b.container ? -1 : a.container > b.container ? 1 : 0),
  );
  const usage: Usage =
    head !== undefined && leftovers.size === ordinary.size
      ? { kind: "removed-service", containers: [head, ...tail] }
      : { kind: "held", holders: names, heldBy: appHolders.size === ordinary.size ? "app" : "other" };
  return { usage, leftovers };
});
