import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths, privateMountsContainerDir } from "@lando/paths";
import { AbsolutePath, ProviderId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { GlobalAppService, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { globalDestroy } from "../../src/operations/global-destroy.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner, openAppBuildResults, recordBuildResult } from "../../src/services/build-results.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";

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

test("global destroy keeps the records a container it left in place still uses", async () => {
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
    await Effect.runPromise(globalDestroy().pipe(Effect.provide(harness.layer)));
    expect(await Bun.file(copy).exists()).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
