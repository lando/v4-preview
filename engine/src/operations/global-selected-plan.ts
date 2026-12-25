import type { AppPlanBase } from "@lando/sdk/schema";
import { mountedStoreNames } from "./mounted-stores.ts";

export const selectGlobalPlan = <P extends AppPlanBase>(plan: P, ids: ReadonlySet<string>): P => {
  const services = Object.fromEntries(Object.entries(plan.services).filter(([id]) => ids.has(id)));
  const stores = mountedStoreNames(services);
  const networking = plan.networking;
  const selectMembers = <T>(members: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(members).filter(([id]) => ids.has(id)));
  return {
    // This slice is also used to compose the applied record; retain the app-wide election.
    ...plan,
    services,
    stores: plan.stores.filter((store) => stores.has(store.name)),
    fileSync: plan.fileSync.filter((entry) => ids.has(String(entry.session.service))),
    ...(plan.fileSyncPolicy === undefined
      ? {}
      : {
          fileSyncPolicy: { ...plan.fileSyncPolicy, services: selectMembers(plan.fileSyncPolicy.services) },
        }),
    ...(networking === undefined
      ? {}
      : {
          networking: {
            ...networking,
            perAppBridge:
              networking.perAppBridge === null
                ? null
                : {
                    ...networking.perAppBridge,
                    aliases: selectMembers(networking.perAppBridge.aliases ?? {}),
                  },
            ...(networking.sharedNetworkMembership === undefined
              ? {}
              : {
                  sharedNetworkMembership: {
                    ...networking.sharedNetworkMembership,
                    aliases: selectMembers(networking.sharedNetworkMembership.aliases),
                  },
                }),
            authoredNetworks: (networking.authoredNetworks ?? [])
              .map((network) => ({
                ...network,
                members: selectMembers(network.members),
              }))
              .filter((network) => Object.keys(network.members).length > 0),
          },
        }),
  };
};

/**
 * What one group of global services builds and applies: its services with only their volumes, because
 * a volume is prepared for its owner by the first apply that creates it. Networking stays app-wide:
 * the provider attaches each service to its own networks anyway, removes recorded networks an applied
 * plan no longer names, and records the applied plan's networks.
 */
export const selectGlobalGroupPlan = <P extends AppPlanBase>(plan: P, ids: ReadonlySet<string>): P => ({
  ...selectGlobalPlan(plan, ids),
  ...(plan.networking === undefined ? {} : { networking: plan.networking }),
});
