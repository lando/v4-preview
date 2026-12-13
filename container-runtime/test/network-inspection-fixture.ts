import type { AppPlanBase } from "@lando/sdk/schema";
import { networkOwnershipLabels } from "../src/native-ownership.ts";

export const ownedNetworkInspection = (plan: AppPlanBase, name: string) => ({
  Id: `id-${name}`,
  Name: name,
  Driver:
    plan.networking?.perAppBridge?.name === name
      ? (plan.networking.perAppBridge.driver ?? "bridge")
      : "bridge",
  Labels: networkOwnershipLabels(plan),
});
