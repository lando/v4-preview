import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { plugin as serviceLando } from "@lando/service-lando";
import { Effect, Layer } from "effect";
import { loadGlobalPlan } from "../../src/global-app/catalog.ts";
import { globalPolicyBucket } from "../../src/global-app/enablement.ts";
import * as GlobalAppLayer from "../../src/global-app/service.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as ConfigLayer from "../../src/services/config.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as PlannerLayer from "../../src/services/planner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const planGlobalApp = async (input: {
  readonly primary: string;
  readonly mailpitEnabled: boolean;
  readonly resetMailpit?: boolean;
}) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "lando-global-primary-policy-"));
  try {
    const root = join(dataRoot, "global");
    await mkdir(root);
    await writeFile(join(root, ".lando.dist.yml"), "services:\n  mailpit:\n    image: axllent/mailpit\n");
    await writeFile(
      join(root, ".lando.yml"),
      `primary: ${input.primary}\nservices:\n  app:\n    image: alpine\n${input.resetMailpit ? "  mailpit: !reset\n" : ""}`,
    );
    const infrastructure = Layer.mergeAll(
      ConfigLayer.layerWith({
        host: { userDataRoot: dataRoot },
        env: {},
        sources: { user: false, env: false },
      }),
      BunFileSystem.layer,
    );
    const registry = PluginRegistryLayer.layerWith({ user: false, app: false }, [serviceLando]);
    const layer = Layer.mergeAll(
      infrastructure,
      registry,
      makeTestStateStore().layer,
      GlobalAppLayer.layer.pipe(Layer.provide(infrastructure)),
      PlannerLayer.layer.pipe(Layer.provide(Layer.mergeAll(registry, infrastructure))),
      Layer.succeed(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
    );
    return await Effect.runPromise(
      Effect.gen(function* () {
        const policy = yield* globalPolicyBucket();
        yield* policy.set({
          revision: 1,
          plugins: {
            [serviceLando.name]: {
              contributions: { mailpit: { defaultEnabled: true, enabled: input.mailpitEnabled } },
            },
          },
        });
        return yield* loadGlobalPlan({ purpose: "create" });
      }).pipe(Effect.provide(layer)),
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
};

test.each([
  { mailpitEnabled: true, services: ["app", "mailpit"], primaryService: "mailpit" },
  { mailpitEnabled: false, services: ["app"], primaryService: "app" },
])("plans $primaryService as primary with Mailpit enabled=$mailpitEnabled", async (scenario) => {
  const result = await planGlobalApp({ primary: "mailpit", mailpitEnabled: scenario.mailpitEnabled });

  if (!result.materialized) throw new Error("Expected a materialized global plan");
  expect(Object.keys(result.plan.services).sort()).toEqual([...scenario.services]);
  expect(result.plan.primaryService).toBe(ServiceName.make(scenario.primaryService));
});

test.each([
  { reason: "the target is misspelled", primary: "mailpti", mailpitEnabled: false },
  {
    reason: "the overlay resets the enabled target",
    primary: "mailpit",
    mailpitEnabled: true,
    resetMailpit: true,
  },
])("rejects an unknown global primary when $reason", async (scenario) => {
  await expect(planGlobalApp(scenario)).rejects.toMatchObject({
    _tag: "LandofileValidationError",
    issues: expect.arrayContaining([
      expect.objectContaining({
        rule: "landofile.service",
        reason: "unknown-primary-service",
        path: ["primary"],
      }),
    ]),
  });
});
