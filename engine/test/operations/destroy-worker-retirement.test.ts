import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { privateMountsContainerDir } from "@lando/paths";
import { AbsolutePath, type AppId } from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { startChildTaskId } from "@lando/sdk/task-progress";
import { Effect, Scope } from "effect";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp, destroyAppForTarget } from "../../src/operations/destroy.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner } from "../../src/services/build-owner.ts";
import {
  HOST_PROXY_WORKER_PROTOCOL_VERSION,
  type HostProxyWorkerRecord,
} from "../../src/subsystems/host-proxy/worker-records.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import {
  type WorkerTeardownTopology,
  makeWorkerTeardownFixture,
} from "./destroy-worker-retirement-support.ts";
import { plan } from "./start-progress-topology-support.ts";

type WorkerScenario = WorkerTeardownTopology & {
  readonly unclaimedWorker?: true;
  readonly handle?: {
    readonly owner: "foreign" | "connected";
    readonly finalizationsOnDestroy: 0 | 1;
  };
};

const foreignHandle = { owner: "foreign", finalizationsOnDestroy: 0 } as const;
const scenarios: readonly [string, WorkerScenario][] = [
  ["cwd", { scope: "scoped", evidence: "foreign-orphan" }],
  ["handle", { scope: "scoped", evidence: "foreign-orphan", handle: foreignHandle }],
  ["inventory handle", { scope: "scoped", evidence: "inventory", handle: foreignHandle }],
  ["inventory only", { scope: "scoped", evidence: "inventory" }],
  ["unclaimed worker", { scope: "scoped", evidence: "inventory", unclaimedWorker: true }],
  ["mixed owners", { scope: "scoped", evidence: "mixed-orphans" }],
  ["mixed foreign handle", { scope: "scoped", evidence: "mixed-orphans", handle: foreignHandle }],
  [
    "mixed connected handle",
    {
      scope: "scoped",
      evidence: "mixed-orphans",
      handle: { owner: "connected", finalizationsOnDestroy: 1 },
    },
  ],
  ["plain mixed owners", { scope: "unscoped", evidence: "mixed-orphans" }],
  ["shared worker across providers", { scope: "unscoped", evidence: "mixed-orphans", docker: "inventory" }],
  [
    "shared worker with connected orphan",
    { scope: "unscoped", evidence: "mixed-orphans", docker: "orphan", handle: foreignHandle },
  ],
];

const seedWorker = async (directory: string, id: AppId) => {
  const record = join(directory, "worker.json");
  const marker = join(directory, ".generation");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const worker = {
    appId: id,
    appRoot: plan.root,
    providerId: plan.provider,
    protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
    transport: "unix-socket",
    // No listener exists at this test-owned path, so ownership cannot authorize signaling.
    socketPath: join(directory, "never-created.sock"),
    pid: 2_147_483_647,
    controlToken: "fixture-control",
    shimPath: join(directory, "fixture-shim"),
    startedAt: "2026-10-01T00:00:00Z",
    sessionId: "fixture-session",
    token: "fixture-token",
    configDigest: "fixture-config",
  } satisfies HostProxyWorkerRecord;
  await writeFile(record, JSON.stringify(worker), { mode: 0o600 });
  await Bun.write(marker, "fixture-generation");
  return [record, marker].map((path) => Bun.file(path));
};

test.each(scenarios)(
  "destroy preserves foreign-only workers and retires eligible workers (%s)",
  async (_, scenario) => {
    const { evidence, scope, handle, docker: dockerEvidence, unclaimedWorker } = scenario;
    const fixture = await makeWorkerTeardownFixture(scenario);
    const { layer, harness, state, ownerKey, localApp, store, original, replacement, observed } = fixture;
    const {
      provider: docker,
      store: dockerStore,
      orphan: dockerOrphan,
      containers,
      volumes,
    } = fixture.docker;
    const { paths } = harness.globalAdmission;
    const mixed = evidence === "mixed-orphans";
    const inventoryOnly = evidence === "inventory";
    const shared = dockerEvidence !== undefined;
    const copy = join(
      privateMountsContainerDir(harness.userDataRoot, ownerKey, plan.provider, "web"),
      "copy-a",
    );
    if (inventoryOnly) await Bun.write(copy, "still-bound");
    const foreignWorker = await seedWorker(paths.hostProxyRunDir(plan.id, plan.root), plan.id);
    const eligibleWorker =
      mixed || unclaimedWorker
        ? await seedWorker(paths.hostProxyRunDir(localApp, plan.root), localApp)
        : undefined;

    const options = {
      ...(scope === "scoped" ? { providerId: plan.provider } : {}),
      volumes: true,
      yes: true,
    };
    let finalizations = 0;
    const destroy =
      handle === undefined
        ? withResolvedCwd(plan.root, destroyApp(options))
        : Effect.gen(function* () {
            const lifecycle = yield* makeAppLifecycle(yield* Scope.Scope);
            const child = yield* lifecycle.stageFresh;
            yield* Scope.addFinalizer(
              child,
              Effect.sync(() => {
                finalizations += 1;
              }),
            );
            yield* lifecycle.replaceCurrent(child);
            const handlePlan = handle.owner === "connected" ? { ...plan, id: localApp } : plan;
            const result = yield* lifecycle.serialize(
              destroyAppForTarget(
                options,
                {
                  plan: handlePlan,
                  root: plan.root,
                  app: { kind: "user", id: handlePlan.id, root: plan.root },
                  landofile: literalTestLandofile({ name: plan.name, services: {} }, plan.root),
                },
                lifecycle.destroyScope,
              ),
            );
            expect(finalizations).toBe(handle.finalizationsOnDestroy);
            return result;
          });
    const bucket = await Effect.runPromise(openArtifactBuildResults(state.service));
    await Effect.runPromise(
      recordArtifactBuildResult(bucket, {
        owner: BuildOwner.root(plan.root).key,
        providerId: plan.provider,
        phase: "artifact",
        service: fixture.service,
        buildKey: "retained-build",
        artifactRef: "lando-build-test",
        artifactOrigin: "build",
        outcome: "complete",
        durationMs: 1,
        transcriptPath: AbsolutePath.make("/tmp/retained-build.log"),
      }),
    );

    let networkReconciliations = 0;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const router = yield* RouterService;
        const registry = yield* RuntimeProviderRegistry;
        const run = destroy.pipe(
          Effect.provideService(RouterService, {
            ...router,
            reconcileAppNetworks: Effect.sync(() => {
              networkReconciliations += 1;
              return undefined;
            }),
          }),
        );
        if (!shared) return yield* run;
        const lando = yield* registry.select(plan.provider);
        return yield* run.pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...registry,
            list: Effect.succeed([plan.provider, docker.id]),
            select: (target) =>
              (typeof target === "string" ? target : target?.provider) === docker.id
                ? Effect.succeed(docker)
                : registry.select(target),
            resourceOwnership: (id, root) => (id === docker.id ? dockerStore : store).summary(root),
            resolveTeardownEvidence: (root, app) =>
              resolveTeardownEvidence(
                root,
                [
                  {
                    ...lando,
                    canCleanupOwnedResources: Effect.succeed(true),
                    resourceOwnership: store.summary,
                  },
                  docker,
                ],
                app,
              ),
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );
    expect(finalizations).toBe(handle === undefined ? 0 : 1);

    const remaining = await Effect.runPromise(store.load(plan.root));
    const retainedFingerprints = mixed ? [replacement.fingerprint] : [];
    if (scope === "unscoped") retainedFingerprints.push(original.fingerprint);
    expect((remaining?.groups.map(({ engine }) => engine?.fingerprint) ?? []).sort()).toEqual(
      retainedFingerprints.sort(),
    );
    const expectedRemovals = mixed ? ["networks", `inventory:${localApp}`] : [];
    if (mixed && !shared) expectedRemovals.unshift("local-data");
    expect(observed.nativeRemovals).toEqual(expectedRemovals);
    if (shared) {
      expect([...volumes]).toEqual([]);
      expect(await Effect.runPromise(dockerStore.summary(plan.root))).toBeUndefined();
    }
    expect(observed.imageReads).toBe(mixed ? 1 : 0);
    if (inventoryOnly) expect(await Bun.file(copy).exists()).toBe(true);
    expect(result).toMatchObject({
      dataVolumesRemoved: mixed,
      servicesDestroyed: dockerEvidence === "orphan" ? [dockerOrphan.service] : [],
    });
    expect([...containers]).toEqual([]);
    expect(result.skipped).toEqual(
      scope === "unscoped"
        ? [{ appId: plan.id, kind: "volume", resource: "data", reason: "foreign inventory" }]
        : undefined,
    );
    expect(observed.routesWithdrawn).toBe(true);
    expect(networkReconciliations).toBe(mixed ? 1 : 0);
    if (eligibleWorker !== undefined)
      expect(await Promise.all(eligibleWorker.map((file) => file.exists()))).toEqual([false, false]);
    expect(await Promise.all(foreignWorker.map((file) => file.exists()))).toEqual([true, true]);
    const progress = harness.events.find((event) => event._tag === "task.tree.start");
    const workerTask = progress?.children.some(
      ({ id }) => id === startChildTaskId(progress.parentId, "host-proxy"),
    );
    expect(workerTask).toBe(eligibleWorker !== undefined);
  },
);
