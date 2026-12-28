import { buildKeyForService } from "@lando/engine/services/build-key";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { buildArtifactWithSources } from "@lando/engine/testing/build-source-store";
import { makePodmanApiClient, layer as makeProviderLayer } from "@lando/provider-lando";
import { ServiceName } from "@lando/sdk/schema";
import { RuntimeProvider, type ServiceType } from "@lando/sdk/services";
import { Effect } from "effect";
import { composeCatalogConfigPlan } from "./catalog-config-app.ts";

export interface BuiltServiceImage {
  readonly ref: string;
  /** Deletes the image; resolves to `removed` when it did. */
  readonly remove: () => Promise<string>;
}

/** Plans one catalog service and builds its image through the live provider, as `lando start` does. */
export const buildServiceImage = async (args: {
  readonly socketPath: string;
  readonly serviceType: ServiceType;
  readonly slug: string;
  readonly service: Record<string, unknown>;
  readonly source: string;
}): Promise<BuiltServiceImage> => {
  const provider = await Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        makeProviderLayer({
          platform: "linux",
          podmanApi: makePodmanApiClient(args.socketPath),
          sanitizeAppliedPlan: stripHostProxyRunLando,
        }),
      ),
    ),
  );
  const serviceName = ServiceName.make("web");
  const plan = await Effect.runPromise(
    composeCatalogConfigPlan({ ...args, serviceName, appRoot: `/tmp/${args.slug}` }),
  );
  const service = plan.services[serviceName];
  if (service === undefined) throw new Error("planned service missing");
  const buildKey = await Effect.runPromise(buildKeyForService(provider, service));
  const artifact = await buildArtifactWithSources(provider, {
    labels: { "dev.lando.test": crypto.randomUUID() },
    app: plan.id,
    service: serviceName,
    plan,
    buildKey,
    ref: `lando-build-test-${crypto.randomUUID()}-${args.slug}`,
  });
  return {
    ref: artifact.ref,
    remove: async () =>
      (await Effect.runPromise(provider.removeArtifact({ ...artifact, pruneParents: true }))).kind,
  };
};
