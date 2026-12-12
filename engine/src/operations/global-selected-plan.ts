import type { AppPlanBase } from "@lando/sdk/schema";
import { mountedStoreNames } from "./mounted-stores.ts";

export const selectGlobalPlan = (plan: AppPlanBase, ids: ReadonlySet<string>): AppPlanBase => {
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
