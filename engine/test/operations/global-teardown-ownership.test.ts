import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  ProviderId,
  type ResourceOwnership,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  GlobalAppService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRouterService, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Layer } from "effect";
import { executeGlobalTeardown, resolveGlobalTeardown } from "../../src/operations/global-lifecycle.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const withHarness = async (
  input: { readonly applied?: boolean; readonly orphan?: boolean; readonly online?: boolean },
  use: (harness: ReturnType<typeof harnessAt>) => Promise<void>,
) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "lando-global-ownership-"));
  const root = AbsolutePath.make(join(dataRoot, "global"));
  await mkdir(root);
  try {
    await use(harnessAt(dataRoot, input));
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
};

const harnessAt = (
  dataRoot: string,
  input: { readonly applied?: boolean; readonly orphan?: boolean; readonly online?: boolean },
) => {
  const root = AbsolutePath.make(join(dataRoot, "global"));
  const app = AppId.make("global");
  const providerId = ProviderId.make("lando");
  const hint: ResourceOwnership = {
    appRoot: root,
    ownerKey: appIdentityKey("owner", root),
    providerId,
    appIds: [app],
  };
  const actions: string[] = [];
  const inventoryReads: Array<{ readonly id: ProviderId; readonly root: AbsolutePath }> = [];
  const plan = {
    id: app,
    name: "global",
    slug: "global",
    provider: providerId,
    services: {},
    routes: [],
    stores: [],
    fileSync: [],
    extensions: {},
    metadata: {
      resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00Z"),
      source: "test",
      runtime: 4 as const,
    },
    root,
    identity: { appRoot: root, ownerKey: hint.ownerKey },
  };
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    isAvailable: Effect.succeed(input.online ?? true),
    appliedPlans: Effect.succeed(input.applied ? [plan] : []),
    list: () =>
      Effect.succeed(
        input.orphan
          ? [
              {
                app,
                appRoot: root,
                providerId,
                service: ServiceName.make("orphan"),
                status: "running" as const,
                publications: { status: "unknown" as const },
                containerId: "owned-container",
                labels: {
                  "dev.lando.app": "global",
                  "dev.lando.app-root": root,
                  "dev.lando.data-root": dataRoot,
                  "dev.lando.service": "orphan",
                },
              },
            ]
          : [],
      ),
    listVolumes: () => Effect.succeed([]),
    bringDown: () =>
      Effect.sync(() => {
        actions.push("destroy");
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
    bringDownObserved: (observed: ServiceRuntimeInfo) =>
      Effect.sync(() => {
        actions.push("removeObservedService");
        return { service: observed.service, action: "removed" as const };
      }),
    cleanupOwnedResources: (cleanupRoot: AbsolutePath) =>
      Effect.sync(() => {
        expect(cleanupRoot).toBe(root);
        actions.push("cleanup");
        return {
          servicesRemoved: [ServiceName.make("inventory-service")],
          networksRemoved: 2,
          volumesRemoved: { data: 3, cache: 0 },
        };
      }),
  };
  const layer = Layer.mergeAll(
    Layer.succeed(StateStore, makeTestStateStore().service),
    LandoEventService.layer,
    Layer.succeed(RouterService, makeTestRouterService()),
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: dataRoot,
        userCacheRoot: join(dataRoot, "cache"),
        userConfRoot: join(dataRoot, "conf"),
        systemPluginRoot: join(dataRoot, "sys"),
        env: {},
        platform: "linux",
      }),
    ),
    Layer.succeed(
      GlobalAppService,
      GlobalAppService.of({
        id: "global",
        providerId: Effect.succeed(providerId),
        root: Effect.succeed(root),
        ensureRoot: Effect.die("no desired root mutation"),
        paths: Effect.succeed({
          root,
          distLandofile: AbsolutePath.make(join(root, ".lando.dist.yml")),
          userLandofile: AbsolutePath.make(join(root, ".lando.yml")),
        }),
        ensureUserLandofile: Effect.die("no desired YAML"),
        ensureRunning: () => Effect.die("no startup"),
        regenerateDist: () => Effect.die("no desired materialization"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        appliedPlansFor: () => Effect.succeed(input.applied ? [plan] : []),
        readAppliedPlanStrict: () => Effect.succeed(input.applied ? plan : undefined),
        resolveAppliedPlan: () => Effect.succeed(input.applied ? plan : undefined),
        list: Effect.succeed([providerId, ProviderId.make("docker")]),
        select: (target) => {
          const id = typeof target === "string" ? target : target?.provider;
          return id === "lando" ? Effect.succeed(provider) : Effect.die("must not select docker");
        },
        resourceOwnership: (id: ProviderId, inventoryRoot: AbsolutePath) => {
          inventoryReads.push({ id, root: inventoryRoot });
          return id === "lando" ? Effect.succeed(hint) : Effect.die("must not read docker inventory");
        },
        resolveTeardownEvidence: () => Effect.die("must not gather evidence from all providers"),
      }),
    ),
  );
  const teardown = Effect.gen(function* () {
    const resolved = yield* resolveGlobalTeardown("destroy");
    return yield* executeGlobalTeardown(resolved, { intent: "destroy", volumes: true, removeState: true });
  }).pipe(Effect.provide(layer));
  return { root, layer, teardown, actions, inventoryReads };
};

test("global destroy merges managed cleanup into the receipt after destroying applied state", async () => {
  // Given managed applied state and a filesystem ownership inventory at the global root.
  await withHarness({ applied: true }, async (harness) => {
    // When global teardown removes the applied state and owned leftovers.
    const receipt = await Effect.runPromise(harness.teardown);
    // Then cleanup follows destroy and its service/volume counts affect the receipt.
    expect(harness.actions).toEqual(["destroy", "cleanup"]);
    expect(receipt).toEqual({
      changed: true,
      routes: "withdrawn",
      services: ["inventory-service"],
      volumesRemoved: { data: 3, cache: 0 },
    });
  });
});

test("global destroy queries only managed inventory when docker is also registered", async () => {
  // Given inventory-only resources and a Docker inventory that must never be queried.
  await withHarness({}, async (harness) => {
    // When global teardown resolves and cleans ownership without an applied plan.
    const receipt = await Effect.runPromise(harness.teardown);
    // Then neither the all-provider resolver nor Docker is needed to find and remove leftovers.
    expect(harness.inventoryReads).toEqual([{ id: ProviderId.make("lando"), root: harness.root }]);
    expect(harness.actions).toEqual(["cleanup"]);
    expect(receipt).toEqual({
      changed: true,
      routes: "withdrawn",
      services: ["inventory-service"],
      volumesRemoved: { data: 3, cache: 0 },
    });
  });
});

test("global teardown fails before mutation when managed inventory survives an offline runtime", async () => {
  // Given managed applied state and nonempty inventory but an unavailable runtime.
  await withHarness({ applied: true, online: false }, async (harness) => {
    // When teardown attempts to use that ownership evidence.
    const result = await Effect.runPromise(harness.teardown.pipe(Effect.result));
    // Then the provider failure precedes destroy, observed removal, and cleanup.
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", providerId: "lando" },
    });
    expect(harness.actions).toEqual([]);
  });
});

test("global orphan destroy uses prepared managed cleanup without all-provider resolution", async () => {
  // Given a managed orphan and an inventory without applied state.
  await withHarness({ orphan: true }, async (harness) => {
    // When global orphan teardown removes the observed container and owned leftovers.
    const receipt = await Effect.runPromise(harness.teardown);
    // Then managed cleanup runs once, after observed removal, and contributes to the receipt.
    expect(harness.actions).toEqual(["removeObservedService", "cleanup"]);
    expect(harness.inventoryReads).toEqual([{ id: ProviderId.make("lando"), root: harness.root }]);
    expect(receipt).toEqual({
      changed: true,
      routes: "withdrawn",
      services: ["orphan", "inventory-service"],
      volumesRemoved: { data: 3, cache: 0 },
    });
  });
});
