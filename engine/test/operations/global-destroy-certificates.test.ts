import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { makeLandoPaths, privateMountsContainerDir } from "@lando/paths";
import { AbsolutePath, ProviderId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { GlobalAppService, RouterService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Schema } from "effect";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { GlobalDestroyResultSchema, globalDestroy } from "../../src/operations/global-destroy.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner, openAppBuildResults, recordBuildResult } from "../../src/services/build-results.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { podmanStorage } from "../support/podman-storage.ts";

for (const evidence of ["applied", "absent"] as const) {
  for (const scoped of [false, true]) {
    for (const purge of [false, true])
      test(`global destroy (${evidence}, scoped=${scoped}, purge=${purge}) removes leaf certificates only when unscoped`, async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), "global-destroy-certificates-")));
        try {
          // Given: the global owner's leaf directory, with or without an applied global app.
          const certsDir = makeLandoPaths({
            userDataRoot: root,
            userCacheRoot: join(root, "cache"),
            userConfRoot: join(root, "conf"),
            systemPluginRoot: join(root, "sys"),
            env: {},
            platform: "linux",
          }).certsDir;
          const appRoot = AbsolutePath.make(join(root, "global"));
          const ownerKey = appIdentityKey("owner", appRoot);
          const { certPath } = serviceCertificatePaths(certsDir, ownerKey, "ssh-agent");
          await Bun.write(certPath, "certificate\n");
          const landoCopy = join(privateMountsContainerDir(root, ownerKey, "lando", "ssh-agent"), "copy-a");
          const dockerCopy = join(privateMountsContainerDir(root, ownerKey, "docker", "ssh-agent"), "copy-b");
          await Bun.write(landoCopy, "lando-private");
          await Bun.write(dockerCopy, "docker-private");
          const harness = await globalTeardownHarness(
            root,
            evidence === "applied" ? { plan: globalPlanAt(appRoot) } : {},
          );
          const readArtifacts = Effect.gen(function* () {
            const bucket = yield* openArtifactBuildResults(yield* StateStore);
            return (yield* bucket.get)?.results ?? [];
          });
          await Effect.runPromise(
            Effect.gen(function* () {
              const bucket = yield* openArtifactBuildResults(yield* StateStore);
              for (const providerId of ["lando", "docker"])
                yield* recordArtifactBuildResult(bucket, {
                  owner: BuildOwner.root(appRoot).key,
                  providerId,
                  service: ServiceName.make("ssh-agent"),
                  phase: "artifact",
                  buildKey: providerId,
                  artifactRef: `global-built-${providerId}`,
                  artifactOrigin: "build",
                  outcome: "complete",
                  durationMs: 1,
                  transcriptPath: AbsolutePath.make(join(root, `${providerId}.log`)),
                });
            }).pipe(Effect.provide(harness.layer)),
          );

          // When
          const result = await Effect.runPromise(
            globalDestroy({
              purge,
              ...(scoped ? { providerId: ProviderId.make("lando") } : {}),
            }).pipe(Effect.provide(harness.layer)),
          );

          // Then: a provider-scoped destroy keeps material another realization may mount, and the
          // absent path reports unchanged without tearing anything down.
          expect(result.outcome).toBe(evidence === "applied" ? "destroyed" : "unchanged");
          expect(result).not.toHaveProperty("skipped");
          if (evidence === "absent") {
            expect(harness.calls).not.toContain("bringDown");
            expect(harness.calls).not.toContain("bringDownObserved");
            expect(harness.calls).not.toContain("ensureReady");
          }
          expect(await Bun.file(certPath).exists()).toBe(scoped);
          expect(await Bun.file(landoCopy).exists()).toBe(false);
          // Global destroy visits one provider, so it cannot prove another one is done with its copies.
          expect(await Bun.file(dockerCopy).exists()).toBe(true);
          const remaining = await Effect.runPromise(readArtifacts.pipe(Effect.provide(harness.layer)));
          expect(
            remaining
              .filter(
                (entry) => entry.owner === BuildOwner.root(appRoot).key && entry.releasedAt === undefined,
              )
              .map((entry) => entry.providerId),
          ).toEqual(scoped ? ["docker"] : []);
          expect(result.builtImages?.released).toBe(purge ? 0 : scoped ? 1 : 2);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
  }
}

test("global destroy removes evidence at the applied root and preserves the configured root", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "global-build-owner-")));
  try {
    const applied = globalPlanAt(AbsolutePath.make(join(root, "actual-global")));
    const configured = globalPlanAt(AbsolutePath.make(join(root, "global")));
    await mkdir(applied.root);
    await mkdir(configured.root);
    const harness = await globalTeardownHarness(root, { plan: applied });
    const kept = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        const buckets = [];
        for (const plan of [applied, configured]) {
          const owner = BuildOwner.fromPlan(plan);
          const path = AbsolutePath.make(
            join(root, "builds", "owners", owner.key, "app", "ssh-agent", "key.log"),
          );
          yield* Effect.promise(async () => {
            await mkdir(join(path, ".."), { recursive: true });
            await writeFile(path, plan.root);
          });
          const bucket = yield* openAppBuildResults(store, owner);
          yield* recordBuildResult(bucket, {
            phase: "app",
            step: "ssh-agent:app:install",
            buildKey: "key",
            service: ServiceName.make("ssh-agent"),
            outcome: "complete",
            durationMs: 1,
            transcriptPath: path,
          });
          buckets.push({ bucket, path });
        }
        const global = yield* GlobalAppService;
        yield* globalDestroy({}).pipe(
          Effect.provideService(GlobalAppService, {
            ...global,
            root: Effect.succeed(applied.root),
            paths: global.paths.pipe(Effect.map((paths) => ({ ...paths, root: applied.root }))),
          }),
        );
        return yield* Effect.forEach(buckets, ({ bucket, path }) =>
          Effect.gen(function* () {
            return {
              entries: yield* bucket.get,
              output: yield* Effect.promise(() => Bun.file(path).exists()),
            };
          }),
        );
      }).pipe(Effect.provide(harness.layer)),
    );

    expect(kept[0]).toEqual({ entries: [], output: false });
    expect(kept[1]?.entries).toHaveLength(1);
    expect(kept[1]?.output).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("global destroy reports a skipped container and keeps the records it still uses", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "global-destroy-skipped-")));
  try {
    const appRoot = AbsolutePath.make(join(root, "global"));
    const ownerKey = appIdentityKey("owner", appRoot);
    const copy = join(privateMountsContainerDir(root, ownerKey, "lando", "ssh-agent"), "copy-a");
    await Bun.write(copy, "still-bound");
    const plan = globalPlanAt(appRoot);
    const harness = await globalTeardownHarness(root, {
      plan,
      destroyOutcome: {
        kind: "removed",
        containers: [],
        volumesRemoved: { data: 0, cache: 0 },
        skipped: [
          {
            appId: plan.id,
            kind: "container",
            resource: "global-ssh-agent-1",
            reason: "unreadable applied state",
          },
        ],
      },
    });
    const result = await Effect.runPromise(globalDestroy().pipe(Effect.provide(harness.layer)));
    const encoded = Schema.encodeSync(GlobalDestroyResultSchema)(result);
    expect(await Bun.file(copy).exists()).toBe(true);
    expect(encoded).toHaveProperty("skipped", [
      {
        appId: "global",
        kind: "container",
        resource: "global-ssh-agent-1",
        reason: "unreadable applied state",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["foreign applied", "foreign inventory", "mixed inventory", "verified", "absent"] as const)(
  "global destroy preserves private copies and does not sweep images for record-only retirement (%s)",
  async (mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "global-build-retirement-")));
    try {
      const appRoot = AbsolutePath.make(join(root, "global"));
      const original = podmanStorage("unix:///run/podman.sock").identity;
      const replacement = podmanStorage(original.endpoint, true).identity;
      const plan = globalPlanAt(appRoot);
      let applied =
        mode === "foreign applied" || mode === "verified" ? { ...plan, engineIdentity: original } : undefined;
      const current = mode === "verified" ? original : replacement;
      const foreign = mode === "foreign applied" || mode === "foreign inventory";
      const copy = join(
        privateMountsContainerDir(root, appIdentityKey("owner", appRoot), plan.provider, "ssh-agent"),
        "copy-a",
      );
      if (foreign) await Bun.write(copy, "still-bound");
      const unrelatedImage = { id: "unrelated-image", refs: [] };
      let present = true;
      let imageReads = 0;
      let networkReconciliations = 0;
      const harness = await globalTeardownHarness(root);

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const base = yield* RuntimeProviderRegistry;
          const router = yield* RouterService;
          const selected = yield* base.select(plan.provider);
          const state = yield* StateStore;
          const plugin = makePluginStateStore(state, AbsolutePath.make(root), {
            enforce: async () => undefined,
            verify: async () => undefined,
          });
          const store = makeResourceOwnershipStore(plan.provider, plugin, original, {});
          const inventoryPlan = { ...plan, stores: [{ kind: "data", name: "data", scope: "app" }] } as const;
          if (mode === "foreign inventory" || mode === "mixed inventory") yield* store.prepare(inventoryPlan);
          if (mode === "mixed inventory")
            yield* makeResourceOwnershipStore(plan.provider, plugin, current, {}).prepare(inventoryPlan);
          const bucket = yield* openArtifactBuildResults(state);
          yield* recordArtifactBuildResult(bucket, {
            owner: BuildOwner.root(appRoot).key,
            providerId: plan.provider,
            service: ServiceName.make("ssh-agent"),
            phase: "artifact",
            buildKey: "global-build",
            artifactRef: "global-owned-image",
            artifactOrigin: "build",
            outcome: "complete",
            durationMs: 1,
            transcriptPath: AbsolutePath.make(join(root, "build.log")),
          });
          const result = yield* globalDestroy({ providerId: plan.provider }).pipe(
            Effect.provideService(RouterService, {
              ...router,
              reconcileAppNetworks: Effect.sync(() => {
                networkReconciliations += 1;
                return undefined;
              }),
            }),
            Effect.provideService(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                base,
                readAppliedPlanStrict: () => Effect.sync(() => applied),
                pruneAppliedPlan: () =>
                  Effect.sync(() => {
                    applied = undefined;
                    return { status: "removed" };
                  }),
                resourceOwnership: () => store.summary(appRoot),
                select: () =>
                  Effect.succeed({
                    ...selected,
                    engineIdentity: current,
                    readEngineIdentity: Effect.succeed(current),
                    cleanupOwnedResources: () =>
                      mode === "mixed inventory"
                        ? Effect.succeed({
                            servicesRemoved: [],
                            networksRemoved: 1,
                            volumesRemoved: { data: 0, cache: 0 },
                          })
                        : Effect.die("foreign inventory cannot authorize native cleanup"),
                    listArtifacts: () =>
                      Effect.sync(() => {
                        imageReads += 1;
                        return present ? [unrelatedImage] : [];
                      }),
                    removeArtifact: ({ ref }) =>
                      Effect.sync(() => {
                        if (ref !== unrelatedImage.id) return { kind: "absent" };
                        present = false;
                        return { kind: "removed" };
                      }),
                  }),
              }),
            ),
            Effect.provideService(EngineRecords, {
              groups: () => store.load(appRoot).pipe(Effect.map((inventory) => inventory?.groups)),
              forget: ({ current, root, appIds }) =>
                makeResourceOwnershipStore(plan.provider, plugin, current, {}).forgetUnverifiedStorageRecords(
                  root,
                  appIds,
                ),
              observe: Effect.die("not used"),
            }),
          );
          return { result, inventory: yield* store.load(appRoot) };
        }).pipe(Effect.provide(harness.layer)),
      );

      expect(result.inventory?.groups.map(({ engine }) => engine?.fingerprint) ?? []).toEqual(
        mode === "mixed inventory" ? [replacement.fingerprint] : [],
      );
      if (mode === "foreign applied") expect(applied).toBeUndefined();
      expect(harness.calls.filter((call) => call === "removeRoutes")).toHaveLength(mode === "absent" ? 0 : 1);
      expect(networkReconciliations).toBe(foreign || mode === "absent" ? 0 : 1);
      expect(harness.calls.filter((call) => call === "bringDown")).toHaveLength(mode === "verified" ? 1 : 0);
      expect(present).toBe(foreign);
      if (foreign) {
        expect(imageReads).toBe(0);
        expect(await Bun.file(copy).exists()).toBe(true);
      }
      expect(result.result.builtImages?.removed ?? 0).toBe(foreign ? 0 : 1);
      expect(result.result).not.toHaveProperty("recordOnly");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
