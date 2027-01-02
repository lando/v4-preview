import { expect, setDefaultTimeout, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { AbsolutePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import * as AppCacheService from "../../src/cache/service.ts";
import { resolveDesiredAppTargetReadOnlyAtRoot } from "../../src/landofile/app-resolution.ts";
import { type WorktreeStart, performActivate } from "../../src/workspaces/local/activate.ts";
import { performCheckout } from "../../src/workspaces/local/checkout.ts";
import {
  applyWorkspaceResourceCeiling,
  providerSupportsResourceCeilings,
} from "../../src/workspaces/local/resource-ceilings.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(30_000);

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

test("applyWorkspaceResourceCeiling caps every service container, preserves tighter authored limits, treats 0 as uncapped, and clamps reservations", () => {
  const claim = { cpus: 2, memoryBytes: 4 * GiB };
  const uncapped = ServiceName.make("uncapped");
  const tighter = ServiceName.make("tighter");
  const looser = ServiceName.make("looser");
  const zeroAuthored = ServiceName.make("zeroAuthored");
  const webPrepare = ServiceName.make("web-prepare");
  const plan = makeExecutableAppPlanFixture({
    services: {
      [uncapped]: makeServicePlanFixture({ name: uncapped }),
      [tighter]: makeServicePlanFixture({
        name: tighter,
        extensions: {
          compose: {
            deploy: {
              resources: {
                limits: { cpus: "0.5", memory: 512 * MiB, pids: 128 },
                reservations: { memory: 256 * MiB },
              },
            },
          },
        },
      }),
      [looser]: makeServicePlanFixture({
        name: looser,
        extensions: {
          compose: {
            restart: "unless-stopped",
            deploy: {
              resources: {
                limits: { cpus: 8, memory: 16 * GiB },
                reservations: { memory: 8 * GiB, devices: [{ capabilities: ["gpu"] }] },
              },
            },
          },
        },
      }),
      [zeroAuthored]: makeServicePlanFixture({
        name: zeroAuthored,
        extensions: {
          compose: {
            deploy: {
              resources: {
                limits: { cpus: 0, memory: 0 },
              },
            },
          },
        },
      }),
      [webPrepare]: makeServicePlanFixture({
        name: webPrepare,
        extensions: { compose: { restart: "no" } },
      }),
    },
  });

  const capped = applyWorkspaceResourceCeiling(plan, claim);

  expect(capped.services[uncapped]?.extensions.compose).toEqual({
    deploy: { resources: { limits: { cpus: 2, memory: 4 * GiB } } },
  });
  expect(capped.services[tighter]?.extensions.compose).toEqual({
    deploy: {
      resources: {
        limits: { cpus: 0.5, memory: 512 * MiB, pids: 128 },
        reservations: { memory: 256 * MiB },
      },
    },
  });
  expect(capped.services[looser]?.extensions.compose).toEqual({
    restart: "unless-stopped",
    deploy: {
      resources: {
        limits: { cpus: 2, memory: 4 * GiB },
        reservations: { memory: 4 * GiB, devices: [{ capabilities: ["gpu"] }] },
      },
    },
  });
  expect(capped.services[zeroAuthored]?.extensions.compose).toEqual({
    deploy: { resources: { limits: { cpus: 2, memory: 4 * GiB } } },
  });
  expect(capped.services[webPrepare]?.extensions.compose).toEqual({
    restart: "no",
    deploy: { resources: { limits: { cpus: 2, memory: 4 * GiB } } },
  });
});

test("providerSupportsResourceCeilings requires native composeSpec and deploy.resources knob", () => {
  const base = makeTestRuntimeProvider().capabilities;
  expect(providerSupportsResourceCeilings(base)).toBe(false);
  expect(
    providerSupportsResourceCeilings({
      ...base,
      composeSpec: "native",
      composeKnobs: { supported: ["restart"] },
    }),
  ).toBe(false);
  expect(
    providerSupportsResourceCeilings({
      ...base,
      composeSpec: "native",
      composeKnobs: { supported: ["deploy.resources"] },
    }),
  ).toBe(true);
});

test("performActivate inspects live capabilities after ensureReady, applies ceilings, reports per-container, and does not pollute app-plan cache", () =>
  withLocalFixture(
    { services: "  web:\n    type: nginx\n", routes: false },
    async (fixture: LocalFixture) => {
      const base = makeTestRuntimeProvider();
      let readyCalled = false;
      const providerWithEnsureReady = () => ({
        ...base,
        id: ProviderId.make("test"),
        capabilities: {
          ...base.capabilities,
          composeSpec: "native" as const,
          composeServiceFields: { supported: ["labels" as const, "configs" as const] },
          // Before ensureReady runs, live cgroups are not yet observed; after ensureReady, deploy.resources is live.
          composeKnobs: {
            supported: readyCalled ? (["deploy.resources"] as const) : ([] as const),
          },
        },
        ensureReady: Effect.sync(() => {
          readyCalled = true;
        }),
      });

      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
        select: () => Effect.sync(providerWithEnsureReady),
      });

      const checkout = await Effect.runPromise(
        fixture.provide(performCheckout(fixture.host, fixture.checkoutCommand())),
      );
      if (checkout.step !== "checkout") throw new Error("Expected checkout.");
      const workspace = fixture.workspaceState({
        checkout: checkout.checkout,
        claim: { cpus: 1.5, memoryBytes: 512 * MiB, enforcement: "pending" },
      });
      const starts: WorktreeStart[] = [];
      const cacheLayer = AppCacheService.layerWithPrivateFileAccess;
      const completed = await Effect.runPromise(
        fixture.provide(
          performActivate(fixture.activateCommand(workspace), (launch) =>
            Effect.sync(() => {
              starts.push(launch);
            }),
          ).pipe(Effect.provide(Layer.merge(cacheLayer, Layer.succeed(RuntimeProviderRegistry, registry)))),
        ),
      );
      expect(readyCalled).toBe(true);
      if (completed.step !== "activate") throw new Error("Expected activate.");
      expect(completed.activation).toEqual({
        enforcement: "per-container",
        trust: "none-required",
        services: ["web"],
      });
      expect(starts).toHaveLength(1);
      const web = ServiceName.make("web");
      const webCompose = starts[0]?.target.plan.services[web]?.extensions.compose as
        | { deploy?: { resources?: { limits?: { cpus?: number; memory?: number } } } }
        | undefined;
      expect(webCompose?.deploy?.resources?.limits).toEqual({ cpus: 1.5, memory: 512 * MiB });

      // Ordinary app-plan cache must exist and NOT hold the workspace-injected resource ceiling.
      const cacheRoot = fixture.paths.roots.userCacheRoot;
      const entries = await readdir(cacheRoot, { recursive: true }).catch(() => [] as string[]);
      expect(entries.length).toBeGreaterThan(0);
      const resolvedAfter = await Effect.runPromise(
        fixture.provide(
          resolveDesiredAppTargetReadOnlyAtRoot(
            AbsolutePath.make(checkout.checkout.root),
            "live",
            "create",
          ).pipe(Effect.provide(Layer.merge(cacheLayer, Layer.succeed(RuntimeProviderRegistry, registry)))),
        ),
      );
      expect(resolvedAfter.plan.services[web]?.extensions.compose).toBeUndefined();
    },
  ));

test("createWorkspace reports provider-unsupported advisory enforcement when provider withholds deploy.resources", () =>
  withLocalFixture({ services: "  web:\n    type: nginx\n", routes: false }, async (fixture) => {
    const location = await Effect.runPromise(fixture.provide(whereAmI(fixture.projectRoot)));
    const local = await Effect.runPromise(fixture.provide(openLocalWorkspaces(location)));
    const created = await Effect.runPromise(
      fixture.provide(local.create({ name: "uncapped-ws", cpus: 0.5, memoryBytes: 256 * MiB })),
    );
    expect(created.receipt.workspace?.claim).toEqual({
      cpus: 0.5,
      memoryBytes: 256 * MiB,
      enforcement: "advisory",
      enforcementReason: "provider-unsupported",
    });
  }));
