import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { type AppliedStateVersionError, appliedStateVersionError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  type VolumeInfo,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  type ContainerDisposition,
  GlobalAppService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";

import { executeGlobalTeardown, resolveGlobalTeardown } from "../../src/operations/global-teardown.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("global");
const planAt = (root: AbsolutePath): AppliedAppPlan =>
  makeAppliedAppPlanFixture({
    id: appId,
    name: "global",
    slug: "global",
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: providerId,
    services: {},
  });

const withRoot = async (use: (dataRoot: string, root: AbsolutePath) => Promise<void>) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "lando-global-teardown-"));
  const root = AbsolutePath.make(join(dataRoot, "global"));
  await mkdir(root);
  try {
    await use(dataRoot, root);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
};

const serviceAt = (root: AbsolutePath): ServiceRuntimeInfo => ({
  app: appId,
  appRoot: root,
  providerId,
  service: ServiceName.make("orphan"),
  status: "running",
  publications: { status: "unknown" as const },
  containerId: "observed-container",
  labels: {
    "dev.lando.app": "global",
    "dev.lando.app-root": root,
    "dev.lando.service": "orphan",
    "dev.lando.data-root": dirname(root),
  },
});

const volumeAt = (root: AbsolutePath, scope: "app" | "global"): VolumeInfo => ({
  ref: { app: appId, store: scope },
  labels: { "dev.lando.scope": scope, "dev.lando.data-root": dirname(root) },
  identity: {
    ownerRoot: root,
    nativeName: scope,
    coordinationKey: scope,
    generation: `generation-${scope}`,
    origin: "created",
  },
});

const harnessAt = (
  dataRoot: string,
  input: {
    readonly plan?: AppliedAppPlan;
    readonly services?: ReadonlyArray<ServiceRuntimeInfo>;
    readonly volumes?: ReadonlyArray<VolumeInfo>;
    readonly receiptError?: AppliedStateVersionError;
  },
) => {
  const root = AbsolutePath.make(join(dataRoot, "global"));
  const selected: Array<string | undefined> = [];
  const removedServices: ServiceRuntimeInfo[] = [];
  const stoppedServices: ServiceRuntimeInfo[] = [];
  const removedVolumes: string[] = [];
  const destroyed: AppliedAppPlan[] = [];
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    appliedPlans: Effect.succeed(input.plan === undefined ? [] : [input.plan]),
    list: () => Effect.succeed(input.services ?? []),
    listVolumes: () => Effect.succeed(input.volumes ?? []),
    bringDownObserved: (service: ServiceRuntimeInfo, containers: ContainerDisposition) =>
      Effect.sync(() => {
        if (containers === "stop") {
          stoppedServices.push(service);
          return { service: service.service, containerId: "observed-container", action: "stopped" as const };
        }
        removedServices.push(service);
        return { service: service.service, action: "removed" as const };
      }),
    removeVolume: (ref: VolumeInfo["ref"]) =>
      Effect.sync(() => {
        removedVolumes.push(ref.store);
        return { outcome: "removed" as const };
      }),
    bringDown: (target: { readonly plan?: AppPlanBase }) =>
      Effect.sync(() => {
        if (target.plan !== undefined) destroyed.push(appliedPlanRecord(target.plan));
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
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
        readAppliedPlanStrict: ({ id, provider: selectedProvider }) =>
          id === appId && selectedProvider === providerId && input.receiptError !== undefined
            ? Effect.fail(input.receiptError)
            : Effect.map(provider.appliedPlans, (plans) => plans.find((plan) => plan.id === id)),
        appliedPlansFor: () =>
          Effect.map(provider.appliedPlans, (plans) => plans.filter((plan) => plan.provider === providerId)),
        appliedStateInventory: (id) =>
          Effect.map(provider.appliedPlans, (plans) => ({
            plans: id === providerId ? plans : [],
            unreadable: [],
          })),
        list: Effect.succeed([providerId, ProviderId.make("docker")]),
        select: (target: AppPlanBase | ProviderId | undefined) => {
          const id = typeof target === "string" ? target : target?.provider;
          selected.push(id);
          return id === "lando" ? Effect.succeed(provider) : Effect.die("must not select default Docker");
        },
        resolveTeardownEvidence: () => Effect.die("must not gather evidence from all providers"),
      }),
    ),
  );
  return { layer, selected, removedServices, stoppedServices, removedVolumes, destroyed };
};

test.each(["stop", "destroy"] as const)(
  "global %s refuses a newer receipt without runtime evidence",
  async (intent) => {
    await withRoot(async (dataRoot) => {
      const receiptError = appliedStateVersionError({
        providerId,
        operation: "applied-state.read",
        appId,
        path: join(dataRoot, "global.json"),
        storedVersion: 11,
        supportedVersion: 10,
        scope: "app",
      });
      const { layer } = harnessAt(dataRoot, { receiptError });
      const refusal = await Effect.runPromise(
        resolveGlobalTeardown(intent).pipe(Effect.provide(layer), Effect.flip),
      );
      expect(refusal).toBe(receiptError);
    });
  },
);

test("global teardown selects only managed-provider evidence at the explicit global root", async () => {
  await withRoot(async (dataRoot, root) => {
    // Given a default Docker provider and a managed applied plan without a dist file.
    const plan = planAt(root);
    const harness = harnessAt(dataRoot, { plan });
    // When global evidence resolves independently of cwd and desired materialization.
    const resolved = await Effect.runPromise(resolveGlobalTeardown().pipe(Effect.provide(harness.layer)));
    // Then managed applied evidence is available while materialized keeps its dist-existence meaning.
    expect(resolved.evidence).toEqual({ kind: "applied", plan });
    expect(resolved.materialized).toBe(false);
    expect(harness.selected).toEqual(["lando", "lando"]);
  });
});

for (const detail of ["owner-key", "canonical-root", "applied-state-provider"] as const) {
  test(`global teardown refuses mismatched ${detail} before mutation`, async () => {
    await withRoot(async (dataRoot, root) => {
      const plan = planAt(root);
      const invalid =
        detail === "owner-key"
          ? { ...plan, identity: { appRoot: root, ownerKey: "wrong" } }
          : detail === "canonical-root"
            ? { ...plan, root: AbsolutePath.make(join(dataRoot, "other")) }
            : { ...plan, provider: ProviderId.make("docker") };
      const harness = harnessAt(dataRoot, { plan: invalid });
      const result = await Effect.runPromise(
        resolveGlobalTeardown().pipe(Effect.provide(harness.layer), Effect.result),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AppResolveError", reason: "mismatch", detail },
      });
      expect(harness.destroyed).toEqual([]);
      expect(harness.removedServices).toEqual([]);
    });
  });
}

for (const volumes of [false, true]) {
  test(`global orphan teardown removes observed containers with volumes=${volumes}`, async () => {
    await withRoot(async (dataRoot, root) => {
      // Given owned global orphans, a foreign-root container, and both volume scopes.
      const owned = serviceAt(root);
      const foreignRoot = AbsolutePath.make(join(dataRoot, "foreign"));
      const foreign = {
        ...owned,
        appRoot: foreignRoot,
        containerId: "foreign-container",
        labels: {
          "dev.lando.app": "global",
          "dev.lando.app-root": foreignRoot,
          "dev.lando.service": "orphan",
        },
      };
      const harness = harnessAt(dataRoot, {
        services: [owned, foreign],
        volumes: [volumeAt(root, "app"), volumeAt(root, "global")],
      });
      // When destroy uses the observed-identity orphan path and its scoped lock.
      const receipt = await Effect.runPromise(
        Effect.gen(function* () {
          const resolved = yield* resolveGlobalTeardown("destroy");
          return yield* executeGlobalTeardown(resolved, { intent: "destroy", volumes, removeState: volumes });
        }).pipe(Effect.provide(harness.layer)),
      );
      // Then only owned containers and requested app-scoped data are removed.
      expect(receipt).toMatchObject({
        changed: true,
        services: ["orphan"],
        volumesRemoved: { data: volumes ? 1 : 0, cache: 0 },
      });
      expect(harness.removedServices).toEqual([owned]);
      expect(harness.removedVolumes).toEqual(volumes ? ["app"] : []);
      expect(harness.destroyed).toEqual([]);
      expect(harness.selected).toEqual(["lando", "lando"]);
    });
  });
}

test("global orphan stop stops observed containers and removes nothing", async () => {
  await withRoot(async (dataRoot, root) => {
    // Given an owned global orphan, a foreign-root container, and an app-scoped volume.
    const owned = serviceAt(root);
    const foreignRoot = AbsolutePath.make(join(dataRoot, "foreign"));
    const foreign = {
      ...owned,
      appRoot: foreignRoot,
      containerId: "foreign-container",
      labels: { ...owned.labels, "dev.lando.app-root": foreignRoot },
    };
    const harness = harnessAt(dataRoot, { services: [owned, foreign], volumes: [volumeAt(root, "app")] });
    // When stop takes the orphan path.
    const receipt = await Effect.runPromise(
      Effect.gen(function* () {
        const resolved = yield* resolveGlobalTeardown();
        return yield* executeGlobalTeardown(resolved, { intent: "stop" });
      }).pipe(Effect.provide(harness.layer)),
    );
    // Then only the owned container is stopped by its observed identity and nothing is removed.
    expect(receipt).toEqual({
      changed: true,
      services: ["orphan"],
      volumesRemoved: { data: 0, cache: 0 },
      containers: [
        { service: ServiceName.make("orphan"), containerId: "observed-container", action: "stopped" },
      ],
    });
    expect(harness.stoppedServices).toEqual([owned]);
    expect(harness.removedServices).toEqual([]);
    expect(harness.removedVolumes).toEqual([]);
    expect(harness.destroyed).toEqual([]);
  });
});

test("global teardown ignores foreign-root applied and observed resources", async () => {
  await withRoot(async (dataRoot) => {
    const foreignRoot = AbsolutePath.make(join(dataRoot, "foreign"));
    const harness = harnessAt(dataRoot, {
      plan: planAt(foreignRoot),
      services: [serviceAt(foreignRoot)],
      volumes: [volumeAt(foreignRoot, "app")],
    });
    const resolved = await Effect.runPromise(resolveGlobalTeardown().pipe(Effect.provide(harness.layer)));
    expect(resolved.evidence).toEqual({ kind: "absent" });
    expect(harness.destroyed).toEqual([]);
    expect(harness.removedServices).toEqual([]);
    expect(harness.removedVolumes).toEqual([]);
  });
});
