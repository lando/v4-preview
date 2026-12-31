import { expect, test } from "bun:test";
import {
  PlanfulVolumeCoverage,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type EngineIdentity,
  ProviderId,
  ServiceName,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { PathsService, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { removeGlobalResources } from "../../src/operations/global-teardown-resources.ts";
import { prepareOwnedResourceCleanupFrom } from "../../src/operations/owned-resource-teardown.ts";
import {
  EngineRecords,
  type ForgetEngineRecordsInput,
  type ForgottenEngineRecords,
} from "../../src/providers/engine-records.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { podmanStorage } from "../support/podman-storage.ts";

const root = AbsolutePath.make("/apps/teardown-foreign");
const providerId = ProviderId.make("test");
const appId = AppId.make("app");
const engineA: EngineIdentity = { fingerprint: "a".repeat(64), endpoint: "unix:///a.sock" };
const engineC: EngineIdentity = { fingerprint: "c".repeat(64), endpoint: "unix:///c.sock" };
const hints = {
  appRoot: root,
  ownerKey: appIdentityKey("owner", root),
  providerId,
  appIds: [appId],
};

const fixture = (storage?: {
  readonly marker: EngineIdentity;
  readonly read: Effect.Effect<EngineIdentity | undefined>;
}) => {
  const forgotten: ForgetEngineRecordsInput[] = [];
  let cleanupCalls = 0;
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: engineC,
    ...(storage === undefined ? {} : { readEngineIdentity: storage.read }),
    isAvailable: Effect.succeed(true),
    getStatus: Effect.succeed({ state: "running" as const }),
    cleanupOwnedResources: () =>
      Effect.sync(() => {
        cleanupCalls += 1;
        return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: 0, cache: 0 } };
      }),
  };
  const releases: ForgottenEngineRecords[] = [
    { engine: storage?.marker ?? engineA, resources: ["lando-app--web", "lando-app"] },
  ];
  const warnings = makeCommandWarnings();
  const records = EngineRecords.of({
    groups: () =>
      Effect.succeed([
        {
          engine: storage?.marker ?? engineA,
          resources: [
            {
              kind: "container" as const,
              nativeName: "lando-app--web",
              service: "web" as never,
              appId,
              appRoot: root,
              ownerKey: hints.ownerKey,
              providerId,
              identityDigest: "digest",
            },
          ],
        },
      ]),
    forget: (input: ForgetEngineRecordsInput) =>
      Effect.sync(() => {
        forgotten.push(input);
        return releases;
      }),
    observe: Effect.die("observe is not used by teardown preparation"),
  });
  const layer = Layer.mergeAll(
    Layer.succeed(CommandWarnings, warnings),
    // The real event service is the invocation's only admission point.
    Events.layerRuntime,
    Layer.succeed(
      // The provider graph supplies the records service; tests provide the same tags directly.
      EngineRecords,
      records,
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      }),
    ),
    // The teardown helpers this test drives ask for these even when they never reach a runtime.
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp", env: {}, platform: "linux" })),
    PrivateFileAccessService.layer,
  );
  return { layer, forgotten, cleanupCalls: () => cleanupCalls, warnings };
};

test.each([
  ["immediately", true],
  ["immediately", false],
  ["after detecting a replacement", true],
] as const)(
  "inventory-only destroy preserves a bound record when the marker becomes unreadable %s (explicit=%s)",
  async (when, forgetForeign) => {
    const marker = podmanStorage(engineA.endpoint).identity;
    let current = when === "immediately" ? undefined : podmanStorage(engineC.endpoint, true).identity;
    const f = fixture({
      marker,
      read: Effect.sync(() => {
        const observed = current;
        current = undefined;
        return observed;
      }),
    });
    const result = await Effect.runPromise(
      prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }, { forgetForeign }).pipe(
        Effect.provide(f.layer),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
    expect(f.forgotten).toEqual([]);
    expect(f.cleanupCalls()).toBe(0);
  },
);

test("preparation refuses a root whose only records belong to another engine", async () => {
  const f = fixture();
  const failure = await Effect.runPromise(
    Effect.flip(
      prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }).pipe(Effect.provide(f.layer)),
    ),
  );
  expect(failure).toMatchObject({ operation: "resource-ownership" });
  expect((failure as { readonly details?: unknown }).details).toMatchObject({
    reason: "foreign-engine",
    endpoint: engineA.endpoint,
    currentEndpoint: engineC.endpoint,
  });
  expect((failure as { readonly remediation: string }).remediation).toContain("--provider=test");
  expect(f.forgotten).toEqual([]);
  expect(f.cleanupCalls()).toBe(0);
});

test("an explicit decision forgets the records, warns, and reports nothing removed", async () => {
  const f = fixture();
  const result = await Effect.runPromise(
    prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }, { forgetForeign: true }).pipe(
      Effect.provide(f.layer),
    ),
  );
  expect(f.forgotten).toEqual([{ providerId, root, appIds: [appId], current: engineC, binding: "legacy" }]);
  expect(f.cleanupCalls()).toBe(0);
  // Preparation forgot the records and returned the cleanup the caller runs; nothing is removed.
  const cleaned = await Effect.runPromise(
    (result as Effect.Effect<unknown>).pipe(
      Effect.provideService(PlanfulVolumeCoverage, undefined),
    ) as Effect.Effect<{
      servicesRemoved: readonly string[];
      networksRemoved: number;
      volumesRemoved: unknown;
    }>,
  );
  expect(cleaned).toMatchObject({
    servicesRemoved: [],
    networksRemoved: 0,
    volumesRemoved: { data: 0, cache: 0 },
  });
  const recorded = await Effect.runPromise(f.warnings.list);
  expect(recorded.map((warning) => warning.code)).toEqual(["LANDO_ENGINE_RECORDS_FORGOTTEN"]);
  expect(recorded[0]?.message).toContain(engineA.endpoint);
  expect(recorded[0]?.remediation).toContain("lando-app--web");
});

/**
 * Both engines hold the same app's records, so every native name and identity digest is identical
 * across the two groups. Only the group says which engine holds a member.
 */
const realStoreFixture = async (engine: "docker" | "podman" = "docker") => {
  const state = makeTestStateStore();
  let cleanupCalls = 0;
  const prior = engine === "docker" ? engineA : podmanStorage(engineA.endpoint).identity;
  const current = engine === "docker" ? engineC : podmanStorage(engineC.endpoint, true).identity;
  const storeFor = (identity?: EngineIdentity) =>
    makeResourceOwnershipStore(
      "test",
      makePluginStateStore(state.service, AbsolutePath.make("/data"), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
      identity,
      engine === "podman" ? {} : undefined,
    );
  const plan: AppPlan = makeAppPlanFixture({
    id: appId,
    name: "app",
    slug: "app",
    root,
    identity: { appRoot: root, ownerKey: hints.ownerKey },
    provider: providerId,
    services: {
      [ServiceName.make("web")]: makeServicePlanFixture({
        type: "compose",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.20" },
      }),
    },
    stores: [{ name: "data", kind: "data", scope: "app" }],
  });
  await Effect.runPromise(storeFor(prior).prepare(plan));
  await Effect.runPromise(storeFor(current).prepare(plan));
  const warnings = makeCommandWarnings();
  const records = EngineRecords.of({
    groups: (id) =>
      id === providerId
        ? storeFor(current)
            .load(root)
            .pipe(Effect.map((inventory) => inventory?.groups))
        : Effect.succeed(undefined),
    forget: (input) =>
      input.binding === "exact"
        ? storeFor(input.current).forgetUnverifiedStorageRecords(input.root, input.appIds)
        : storeFor(input.current).forgetForeign(input.root, input.appIds),
    observe: Effect.die("observe is not used by teardown preparation"),
  });
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: current,
    ...(engine === "podman" ? { readEngineIdentity: Effect.succeed(current) } : {}),
    isAvailable: Effect.succeed(true),
    getStatus: Effect.succeed({ state: "running" as const }),
    cleanupOwnedResources: () =>
      Effect.sync(() => {
        cleanupCalls += 1;
        return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: 0, cache: 0 } };
      }),
  };
  const layer = Layer.mergeAll(
    Layer.succeed(CommandWarnings, warnings),
    // The real event service is the invocation's only admission point.
    Events.layerRuntime,
    Layer.succeed(EngineRecords, records),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      }),
    ),
  );
  return { layer, warnings, storeFor, prior, current, cleanupCalls: () => cleanupCalls };
};

test.each(["docker", "podman"] as const)(
  "%s explicit destroy on a mixed root cleans here and forgets only the foreign group",
  async (engine) => {
    const f = await realStoreFixture(engine);
    const loaded = await Effect.runPromise(f.storeFor(f.current).load(root));
    expect(loaded?.groups).toHaveLength(2);

    const cleanup = await Effect.runPromise(
      prepareOwnedResourceCleanupFrom(
        [{ appRoot: root, ownerKey: hints.ownerKey, providerId, appIds: [appId] }],
        root,
        { volumes: true },
        { forgetForeign: true },
      ).pipe(Effect.provide(f.layer)),
    );
    await Effect.runPromise(
      (cleanup as Effect.Effect<unknown>).pipe(Effect.provideService(PlanfulVolumeCoverage, undefined)),
    );
    // The connected engine's cleanup ran and the other engine's group was forgotten, with a warning.
    expect(f.cleanupCalls()).toBe(1);
    const after = await Effect.runPromise(f.storeFor(f.current).load(root));
    expect(after?.groups.map((group) => group.engine?.fingerprint)).toEqual([f.current.fingerprint]);
    const recorded = await Effect.runPromise(f.warnings.list);
    expect(recorded.map((warning) => warning.code)).toEqual(["LANDO_ENGINE_RECORDS_FORGOTTEN"]);
    expect(recorded[0]?.context?.engine).toBe(f.prior.fingerprint);
  },
);

test("a plain destroy on a mixed root cleans here and keeps the foreign group", async () => {
  const f = await realStoreFixture();
  const foreignBefore = JSON.stringify(
    (await Effect.runPromise(f.storeFor(engineC).load(root)))?.groups.find(
      (group) => group.engine?.fingerprint === engineA.fingerprint,
    ),
  );
  const cleanup = await Effect.runPromise(
    prepareOwnedResourceCleanupFrom(
      [{ appRoot: root, ownerKey: hints.ownerKey, providerId, appIds: [appId] }],
      root,
      { volumes: true },
    ).pipe(Effect.provide(f.layer)),
  );
  await Effect.runPromise(
    (cleanup as Effect.Effect<unknown>).pipe(Effect.provideService(PlanfulVolumeCoverage, undefined)),
  );
  expect(f.cleanupCalls()).toBe(1);
  const after = await Effect.runPromise(f.storeFor(engineC).load(root));
  expect(
    JSON.stringify(after?.groups.find((group) => group.engine?.fingerprint === engineA.fingerprint)),
  ).toBe(foreignBefore);
  expect(await Effect.runPromise(f.warnings.list)).toEqual([]);
});

test.each([
  { kind: "user" as const, command: "lando destroy --provider=test --keep-data --yes" },
  { kind: "global" as const, command: "lando global:destroy --provider=test --yes" },
  { kind: "scratch" as const, command: "lando scratch:destroy scratch-one --keep-volumes --yes" },
])("a $kind refusal names the command that reaches that owner", async ({ kind, command }) => {
  const f = fixture();
  const owner = { kind, id: kind === "scratch" ? "scratch-one" : "app" };
  const failure = await Effect.runPromise(
    Effect.flip(
      prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }, { owner }).pipe(
        Effect.provide(f.layer),
      ),
    ),
  );
  expect((failure as { readonly remediation: string }).remediation).toContain(`\`${command}\``);
});

test("a refusal with no known owner gives a choice of owner-specific commands", async () => {
  const f = fixture();
  const failure = await Effect.runPromise(
    Effect.flip(
      prepareOwnedResourceCleanupFrom([hints], root, { volumes: true }).pipe(Effect.provide(f.layer)),
    ),
  );
  expect(failure.remediation.match(/`lando [^`]+`/gu)).toEqual([
    "`lando destroy --provider=test --keep-data --yes`",
    `\`lando destroy --root ${root} --provider=test --keep-data --yes\``,
    "`lando global:destroy --provider=test --yes`",
    "`lando scratch:destroy <scratch-id> --keep-volumes --yes`",
  ]);
});

test("global:destroy --provider forgets a foreign engine's records for the global owner", async () => {
  const f = fixture();
  const resolved = {
    paths: { root, distLandofile: AbsolutePath.make("/unused"), userLandofile: AbsolutePath.make("/unused") },
    provider: { ...TestRuntimeProvider, id: providerId, engineIdentity: engineC },
    evidence: { kind: "owned" as const, ownership: [hints] },
    materialized: false,
    explicit: true,
  };
  const receipt = await Effect.runPromise(
    removeGlobalResources(resolved, { volumes: true, removeState: true }).pipe(
      Effect.provide(f.layer),
      Effect.provideService(RouterService, makeTestRouterService()),
    ),
  );
  expect(f.forgotten).toEqual([{ providerId, root, appIds: [appId], current: engineC, binding: "legacy" }]);
  expect(f.cleanupCalls()).toBe(0);
  expect(receipt).toMatchObject({ changed: false, services: [], volumesRemoved: { data: 0, cache: 0 } });
  expect((await Effect.runPromise(f.warnings.list)).map((warning) => warning.code)).toEqual([
    "LANDO_ENGINE_RECORDS_FORGOTTEN",
  ]);
});

test.each(["plan", "inventory"] as const)(
  "global:destroy --provider keeps routes and bound %s records when the marker cannot be read",
  async (binding) => {
    const marker = podmanStorage(engineA.endpoint).identity;
    const f = fixture({ marker, read: Effect.succeed(undefined) });
    const plan = appliedPlanRecord({
      ...makeAppPlanFixture({ id: appId, provider: providerId, root }),
      ...(binding === "plan" ? { engineIdentity: marker } : {}),
    });
    const result = await Effect.runPromise(
      removeGlobalResources(
        {
          paths: { root, distLandofile: root, userLandofile: root },
          provider: { ...TestRuntimeProvider, id: providerId, readEngineIdentity: Effect.succeed(undefined) },
          evidence: { kind: "applied", plan },
          materialized: false,
          explicit: true,
        },
        { volumes: false, removeState: true },
      ).pipe(
        Effect.provideService(RouterService, {
          ...makeTestRouterService(),
          removeRoutes: () => Effect.die("unverified storage must not authorize withdrawal"),
        }),
        Effect.provide(f.layer),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
    expect(f.forgotten).toEqual([]);
    expect(f.cleanupCalls()).toBe(0);
  },
);
