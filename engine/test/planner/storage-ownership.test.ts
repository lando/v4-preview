import { expect, test } from "bun:test";
import { LandofileValidationError, ServiceFeatureError } from "@lando/sdk/errors";
import { PortablePath, ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { SERVICE_FEATURES_EXTENSION_KEY, toAppFeatureDraft } from "../../src/planner/extensions.ts";
import { prepareServiceMounts } from "../../src/planner/mounts.ts";
import type { PreFinalizationServicePlan } from "../../src/services/draft.ts";
import { composeService } from "../../src/services/feature.ts";

const context = { appRoot: "/srv/app", appSlug: "app", serviceName: "web" };
const prepare = (servicePlan: PreFinalizationServicePlan) =>
  prepareServiceMounts({ context, servicePlan, normalizedConfig: {}, storage: undefined });

test("addStorage retains each-writer ownership at the canonical volume target", async () => {
  const service = await Effect.runPromise(
    composeService({
      appName: "myapp",
      base: {
        name: ServiceName.make("web"),
        type: "custom",
        provider: ProviderId.make("test"),
        primary: true,
        defaultFeatures: [],
      },
      baseKind: "lando",
      appRoot: context.appRoot,
      appSlug: context.appSlug,
      normalizedConfig: {},
      features: [
        {
          id: "test.cache",
          definition: {
            id: "test.cache",
            priority: 1,
            apply: (ctx) =>
              Effect.sync(() =>
                ctx.addStorage(
                  { store: "shared", target: PortablePath.make("/data/cache/"), readOnly: false },
                  { owner: "each-writer" },
                ),
              ),
          },
        },
      ],
    }),
  );
  expect(service.extensions[SERVICE_FEATURES_EXTENSION_KEY]).toMatchObject({
    dataTrees: [{ target: "/data/cache", owner: "each-writer" }],
  });
  const result = prepare(service);
  if (result instanceof ServiceFeatureError || result instanceof LandofileValidationError) throw result;
  expect(result.servicePlan.mounts).toContainEqual(expect.objectContaining({ target: "/data/cache" }));
  expect(result.storageOwnership).toEqual([{ target: "/data/cache", owner: "each-writer" }]);
  expect(result.servicePlan.extensions[SERVICE_FEATURES_EXTENSION_KEY]).toMatchObject({
    dataTrees: [{ target: "/data/cache", owner: "each-writer" }],
  });
});

const recorded = (dataTrees: unknown) =>
  makeServicePlanFixture({
    extensions: { [SERVICE_FEATURES_EXTENSION_KEY]: { dataTrees } },
  });
const restore = (servicePlan: ServicePlan) =>
  toAppFeatureDraft({
    name: "web",
    servicePlan,
    serviceResolution: { base: "lando", normalizedConfig: {}, features: [] },
    featureIds: [],
    primary: true,
  });

test("recorded untagged owners remain planned-user claims at the canonical destination", () => {
  expect(restore(recorded([{ target: "/var/./old/../solr/", seededOwners: ["solr"] }]))).toMatchObject({
    storageOwnership: [{ target: "/var/solr", owner: "planned-user", seededOwners: ["solr"] }],
  });
});

test.each([
  { dataTrees: "not an array" },
  { dataTrees: [{ target: "/data", owner: "unknown", seededOwners: [] }] },
  { dataTrees: [{ target: "/data", seededOwners: "root" }] },
  { dataTrees: [{ target: "/data", owner: "planned-user" }] },
  { dataTrees: [{ target: "/data", owner: "each-writer", seededOwners: [] }] },
  { dataTrees: [{ target: "relative", owner: "each-writer" }] },
])("malformed ownership is refused before mount filtering: %j", ({ dataTrees }) => {
  const service = recorded(dataTrees);
  expect(restore(service)).toBeInstanceOf(ServiceFeatureError);
  expect(prepare(service)).toBeInstanceOf(ServiceFeatureError);
});
