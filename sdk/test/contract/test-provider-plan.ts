import { AbsolutePath, type AppPlan, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

export const testProviderPlan: AppPlan = makeExecutableAppPlanFixture({
  root: AbsolutePath.make("/tmp/lando-sdk-contract-myapp"),
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({
      type: "node",
      artifact: { kind: "ref", ref: "node:22-alpine" },
    }),
  },
});
