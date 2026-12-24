import { type AppPlanBase, LANDO_SHARED_CROSS_APP_NETWORK, landoNetworkingPlan } from "@lando/sdk/schema";

const digest = (value: string): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 12);

const PHYSICAL_NAME = /^lando-vm-([0-9a-f]{12})-([0-9a-f]{12})$/u;

/** Whether a physical bridge realizes a logical network, under any machine generation. */
export const isWindowsMachineNetworkName = (physical: string, logical: string): boolean =>
  PHYSICAL_NAME.exec(physical)?.[2] === digest(logical);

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
  const generation = digest(createdAt);
  const physical = (name: string) => {
    // A scoped plan never joins the historical bridge; keep the name bring-up refuses.
    if (name === LANDO_SHARED_CROSS_APP_NETWORK && plan.identity?.dataRoot !== undefined) return name;
    const existing = PHYSICAL_NAME.exec(name);
    if (existing !== null) {
      if (existing[1] !== generation)
        throw new Error("Network plan belongs to another Podman machine generation");
      return name;
    }
    return `lando-vm-${generation}-${digest(name)}`;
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
