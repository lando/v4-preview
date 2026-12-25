import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type BindMountPlan,
  PortablePath,
  ProviderId,
  type ServicePlan,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { infoForPlan } from "../../src/operations/info.ts";

export const service: ServicePlan = makeServicePlanFixture({
  type: "node",
  provider: ProviderId.make("podman"),
});
export const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("storage-info"),
  name: "storage-info",
  slug: "storage-info",
  root: AbsolutePath.make("/host/app"),
  provider: service.provider,
  services: { [service.name]: service },
  primaryService: undefined,
});
/** Full resolved app-source bind; used as ServiceInfo.appMount projection shape and plan fixture. */
export const appMount = {
  type: "bind" as const,
  role: "app" as const,
  source: plan.root,
  target: PortablePath.make("/app"),
  readOnly: false,
  includes: [".git"],
  excludes: ["node_modules"],
  realization: "passthrough" as const,
};

/** ServicePlan with the app bind in the one mounts list. */
export const withAppMount = (base: ServicePlan = service, bind: BindMountPlan = appMount): ServicePlan =>
  makeServicePlanFixture({
    ...base,
    mounts: [...base.mounts.filter((m) => !(m.type === "bind" && m.role === "app")), bind],
  });

export const runInfo = async (
  selected: ServicePlan,
  mounts?: ServiceRuntimeInfo["mounts"],
  labels?: ServiceRuntimeInfo["labels"],
  health?: ServiceRuntimeInfo["health"],
  selectedPlan: AppPlan = plan,
) => {
  const calls: string[] = [];
  const provider = {
    ...TestRuntimeProvider,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.sync(() => {
        calls.push(`inspect:${target.service}`);
        return {
          app: selectedPlan.id,
          service: target.service,
          providerId: selectedPlan.provider,
          status: "running" as const,
          publications: { status: "present" as const, bindings: [] },
          ...(health === undefined ? {} : { health }),
          ...(mounts === undefined ? {} : { mounts }),
          ...(labels === undefined ? {} : { labels }),
        };
      }),
  };
  const layer = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([selectedPlan.provider]),
      select: () =>
        Effect.sync(() => {
          calls.push("select");
          return provider;
        }),
    }),
  );
  const result = await Effect.runPromise(
    infoForPlan({ ...selectedPlan, services: { [selected.name]: selected } }).pipe(Effect.provide(layer)),
  );
  return { row: result.services[0], calls };
};
