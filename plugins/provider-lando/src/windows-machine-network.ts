import {
  windowsMachineNetworkGeneration,
  windowsMachineNetworkName,
} from "@lando/container-runtime/windows-machine-network-name";
import { type AppPlanBase, LANDO_SHARED_CROSS_APP_NETWORK, landoNetworkingPlan } from "@lando/sdk/schema";

/**
 * Keep logical app DNS aliases while isolating Podman's physical bridges from
 * stale Netavark rules left in the WSL network namespace by another VM.
 */
export const windowsMachineNetworkPlan = (plan: AppPlanBase, createdAt: string): AppPlanBase => {
  const networking =
    plan.networking ??
    landoNetworkingPlan({
      slug: plan.slug,
      serviceNames: Object.keys(plan.services),
      sharedCrossAppNetwork: true,
      ...(plan.identity === undefined ? {} : { identity: plan.identity }),
    });
  const physical = (name: string) => {
    // A scoped plan never joins the historical bridge; keep the name bring-up refuses.
    if (name === LANDO_SHARED_CROSS_APP_NETWORK && plan.identity?.dataRoot !== undefined) return name;
    const generation = windowsMachineNetworkGeneration(name);
    if (generation !== undefined) {
      if (generation !== windowsMachineNetworkGeneration(windowsMachineNetworkName(createdAt, name)))
        throw new Error("Network plan belongs to another Podman machine generation");
      return name;
    }
    return windowsMachineNetworkName(createdAt, name);
  };
  return {
    ...plan,
    networking: {
      ...networking,
      ...(networking.authoredNetworks === undefined
        ? {}
        : {
            authoredNetworks: networking.authoredNetworks.map((network) =>
              network.external ? network : { ...network, name: physical(network.name) },
            ),
          }),
      perAppBridge:
        networking.perAppBridge === null
          ? null
          : { ...networking.perAppBridge, name: physical(networking.perAppBridge.name) },
      ...(networking.sharedNetworkMembership === undefined
        ? {}
        : {
            sharedNetworkMembership: {
              ...networking.sharedNetworkMembership,
              name: physical(networking.sharedNetworkMembership.name),
            },
          }),
    },
  };
};
