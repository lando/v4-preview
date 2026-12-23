import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlanBase, landoNetworkNames } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import { inspectOwnedNativeId, isSharedNetwork, networkOwnershipLabels } from "./native-ownership.ts";
import { type makeResourceOwnershipStore, ownershipFailure } from "./resource-ownership.ts";

/** Whether a runtime refused to remove a network because a container still uses it. */
export const networkInUse = ({ status, body }: EngineHttpResponse): boolean =>
  ((status === 403 || status === 409) && /active endpoints|in use/iu.test(body)) ||
  (status === 500 && /network is being used/iu.test(body));

/** Run only after bring-up has detached replaced containers from their old networks. */
export const removeOrphanedNetworks = Effect.fn("RuntimeProvider.removeOrphanedNetworks")(function* (
  plan: AppPlanBase,
  previous: AppPlanBase | undefined,
  options: {
    readonly api?: {
      readonly request?: (request: EngineHttpRequest) => Effect.Effect<EngineHttpResponse, ProviderError>;
    };
    readonly ctx: ProviderErrorContext;
    readonly store: ReturnType<typeof makeResourceOwnershipStore>;
  },
) {
  if (previous === undefined) return;
  const current = new Set(landoNetworkNames(plan));
  // The previous per-app bridge is orphaned too when its name changed (a scratch app
  // replanned into the `s--` namespace, or a rename): nothing else names the old
  // bridge once the new plan is applied. Ownership labels still gate removal, so a
  // same-named network another app owns is never touched.
  const previousBridge = previous.networking?.perAppBridge;
  const orphaned = [
    ...new Map(
      [
        ...(previousBridge === undefined || previousBridge === null
          ? []
          : [{ name: previousBridge.name, external: false }]),
        ...(previous.networking?.authoredNetworks ?? []),
      ].map((network) => [network.name, network] as const),
    ).values(),
  ].filter(
    (network) =>
      !network.external &&
      !current.has(network.name) &&
      !isSharedNetwork(previous, network.name) &&
      !isSharedNetwork(plan, network.name),
  );
  if (orphaned.length === 0) return;
  const api = options.api;
  if (api?.request === undefined) return yield* Effect.fail(ownershipFailure(options.ctx.providerId));
  const inventory = yield* options.store.loadOwned(previous.root);
  const labels = networkOwnershipLabels(previous);
  for (const network of orphaned) {
    const id = yield* inspectOwnedNativeId(
      api,
      {
        kind: "network",
        name: network.name,
        labels,
        legacy: "reject",
        exactName: true,
      },
      options.ctx,
    );
    if (id !== undefined) {
      const response = yield* api.request({ method: "DELETE", path: `/networks/${encodeURIComponent(id)}` });
      if (networkInUse(response)) continue;
      if (![200, 204, 404].includes(response.status))
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: options.ctx.providerId,
            operation: "cleanupOwnedResources",
            message: "Verified resource removal failed.",
            remediation: options.ctx.remediation,
          }),
        );
    }
    for (const resource of inventory?.resources ?? []) {
      if (
        resource.kind === "network" &&
        resource.nativeName === network.name &&
        resource.appId === previous.id
      )
        yield* options.store.retire(previous.root, resource);
    }
  }
});
