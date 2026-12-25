import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppRef,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

export const app: AppRef = { kind: "user", id: "gpg-test", root: AbsolutePath.make("/apps/gpg-test") };
const service = (name: string, eligible: boolean): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "lando",
    provider: ProviderId.make("lando"),
    environment: { KEEP: "yes" },
    extensions: eligible ? { "@lando/core/gpg-agent": { forward: true } } : {},
  });
export const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make(app.id),
  name: app.id,
  slug: app.id,
  root: app.root,
  provider: ProviderId.make("lando"),
  services: {
    [ServiceName.make("web")]: service("web", true),
    [ServiceName.make("db")]: service("db", false),
  },
});
