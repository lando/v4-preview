import { expect, test } from "bun:test";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { removeGlobalResources } from "../../src/operations/global-teardown-resources.ts";
import { prepareOwnedResourceTeardown } from "../../src/operations/owned-resource-teardown.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import * as Events from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

test.each([
  { kind: "global", command: "lando global:destroy --provider=test --yes" },
  { kind: "user", command: "lando destroy --provider=test --keep-data --yes" },
  { kind: "scratch", command: "lando scratch:destroy scratch-one --keep-volumes --yes" },
] as const)("mixed $kind teardown names its own recovery command", async ({ kind, command }) => {
  const root = AbsolutePath.make(`/data/${kind}`);
  const providerId = ProviderId.make("test");
  const id = AppId.make(kind === "scratch" ? "scratch-one" : kind);
  const plan = makeAppPlanFixture({ id, name: id, slug: id, root, provider: providerId });
  const plugin = makePluginStateStore(makeTestStateStore().service, AbsolutePath.make("/data"), {
    enforce: async () => undefined,
    verify: async () => undefined,
  });
  const original = { fingerprint: "a".repeat(64), endpoint: "unix:///original.sock" };
  const current = { fingerprint: "b".repeat(64), endpoint: "unix:///current.sock" };
  const oldStore = makeResourceOwnershipStore(providerId, plugin, original);
  const store = makeResourceOwnershipStore(providerId, plugin, current);
  await Effect.runPromise(oldStore.prepare(plan));
  await Effect.runPromise(store.prepare(plan));
  const ownership = await Effect.runPromise(store.summary(root));
  if (ownership === undefined) throw new Error("Missing mixed ownership inventory");
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: current,
    getStatus: Effect.succeed({ state: "running" } as const),
    cleanupOwnedResources: makeOwnedResourcesCleanup({
      store,
      ctx: { providerId, env: {}, remediation: "Reconnect the fixture." },
      api: { request: () => Effect.succeed({ status: 404, body: "" }) },
    }),
  };
  const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) });
  const records = EngineRecords.of({
    groups: () => Effect.map(store.load(root), (inventory) => inventory?.groups),
    forget: () => Effect.die("Plain cleanup must not forget"),
    observe: Effect.die("Not a sweep"),
  });
  const options = { volumes: false, removeState: true };
  const skippedResources =
    kind === "global"
      ? removeGlobalResources(
          {
            paths: { root, distLandofile: root, userLandofile: root },
            provider,
            evidence: { kind: "owned", ownership: [ownership] },
            explicit: false,
            materialized: false,
          },
          options,
        ).pipe(Effect.map(({ skipped }) => skipped))
      : prepareOwnedResourceTeardown([ownership], root, options, {
          owner: { kind, id },
          rootExists: true,
        }).pipe(
          Effect.flatMap(({ cleanup }) => cleanup),
          Effect.map(({ skipped }) => skipped),
        );

  const skipped = await Effect.runPromise(
    skippedResources.pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(EngineRecords, records),
      Effect.provideService(PathsService, makeLandoPaths()),
      Effect.provide([Events.layerRuntime, PrivateFileAccessService.layer]),
    ),
  );

  expect(skipped?.map(({ remediation }) => remediation?.match(/`lando [^`]+`/gu))).toEqual([
    [`\`${command}\``],
    [`\`${command}\``],
  ]);
  expect(skipped?.map(({ remediation }) => remediation?.includes(original.endpoint))).toEqual([true, true]);
});
