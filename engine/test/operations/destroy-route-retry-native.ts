import {
  makeOwnedResourcesCleanup,
  type makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type ServiceName,
  landoNativeAppSlug,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { Effect } from "effect";

export const routeRetryNative = (plan: AppPlan, service: ServiceName, hasContainer: boolean) => {
  const { id, root, provider: providerId } = plan;
  const name = landoServiceContainerName(landoNativeAppSlug(plan), service);
  const nativeId = "connected-inventory-container";
  const volume = plan.stores[0];
  let containerPresent = hasContainer;
  let volumePresent = volume !== undefined;
  let refuseRemoval = false;
  const failure = new ProviderUnavailableError({
    providerId,
    operation: "cleanupOwnedResources",
    message: "Fixture removal failed.",
    remediation: "Retry fixture cleanup.",
  });
  return {
    failure,
    refuse: (enabled: boolean) => {
      refuseRemoval = enabled;
    },
    holdings: () => ({ containerPresent, volumePresent }),
    cleanup: (store: ReturnType<typeof makeResourceOwnershipStore>) =>
      makeOwnedResourcesCleanup({
        ctx: { providerId, remediation: "Retry fixture cleanup.", env: {} },
        store,
        endpointNamespace: "route-retry-fixture",
        api: {
          request: ({ method, path }) =>
            Effect.suspend(() => {
              if (method === "DELETE" && path === `/containers/${nativeId}?force=true&v=true`) {
                if (refuseRemoval) return Effect.fail(failure);
                containerPresent = false;
                return Effect.succeed({ status: 204, body: "" });
              }
              if (volume !== undefined && path === `/volumes/${volume.name}`) {
                if (method === "DELETE") {
                  volumePresent = false;
                  return Effect.succeed({ status: 204, body: "" });
                }
                if (volumePresent && method === "GET")
                  return Effect.succeed({
                    status: 200,
                    body: JSON.stringify({
                      Name: volume.name,
                      Labels: {
                        ...volumeOwnershipLabels(plan, volume),
                        "dev.lando.app": id,
                        "dev.lando.scope": volume.scope,
                        "dev.lando.volume-instance": "fixture-volume-instance",
                      },
                    }),
                  });
              }
              if (method === "GET" && containerPresent && path === `/containers/${name}/json`)
                return Effect.succeed({
                  status: 200,
                  body: JSON.stringify({
                    Id: nativeId,
                    Config: {
                      Labels: {
                        "dev.lando.app": id,
                        "dev.lando.app-root": root,
                        "dev.lando.service": service,
                        "dev.lando.provider": providerId,
                      },
                    },
                  }),
                });
              return method === "GET"
                ? Effect.succeed({ status: 404, body: "" })
                : Effect.die("unexpected native mutation");
            }),
        },
      }),
  };
};
