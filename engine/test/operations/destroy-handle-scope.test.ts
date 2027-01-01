import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ProviderId, appliedPlanRecord } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import { startDetachedHostProxyWorker } from "../../src/subsystems/host-proxy/detached-worker.ts";
import { probeWorker } from "../../src/subsystems/host-proxy/worker-control.ts";
import {
  HOST_PROXY_WORKER_PROTOCOL_VERSION,
  type HostProxyWorkerRecord,
} from "../../src/subsystems/host-proxy/worker-records.ts";
import { readWorkerRecord } from "../../src/subsystems/host-proxy/worker-state-file.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { openManagedHandle } from "./destroy-managed-handle-support.ts";
import { makeWorkerTeardownFixture } from "./destroy-worker-retirement-support.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const app = { kind: "user", id: plan.id, root: plan.root } as const;

test.each(["foreign", "owning"] as const)(
  "an app handle closes its managed scope only on verified teardown or outer closure (%s applied plan)",
  async (placement) => {
    const foreign = placement === "foreign";
    const storage = podmanStorage("unix:///run/podman.sock").identity;
    const current = foreign ? podmanStorage(storage.endpoint, true).identity : storage;
    const recorded = appliedPlanRecord({ ...plan, engineIdentity: storage });
    const appliedPlans = [recorded];
    const containers = new Set(foreign ? [] : ["original-web"]);
    const container = {
      app: plan.id,
      appRoot: plan.root,
      providerId: plan.provider,
      service: web.name,
      status: "running",
      containerId: "original-web",
      publications: { status: "unknown" },
    } as const;
    const harness = makeHarness({
      appliedPlans,
      resolveAppliedPlan: () => Effect.sync(() => appliedPlans[0]),
      providerOverrides: {
        readEngineIdentity: Effect.succeed(current),
        list: () => Effect.sync(() => (containers.has(container.containerId) ? [container] : [])),
        bringDown: ({ app }) =>
          Effect.sync(() => {
            expect(app).toBe(plan.id);
            expect(containers.delete(container.containerId)).toBe(true);
            appliedPlans.pop();
            return {
              kind: "removed" as const,
              containers: [
                { service: web.name, containerId: container.containerId, action: "removed" as const },
              ],
              volumesRemoved: { data: 0, cache: 0 },
            };
          }),
      },
    });
    let finalizations = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const handle = yield* openManagedHandle(
          { phase: "applied", plan: recorded, root: plan.root, app },
          Effect.sync(() => {
            finalizations += 1;
          }),
        );
        const mismatched = yield* handle.destroy({ providerId: ProviderId.make("docker") }).pipe(Effect.flip);
        expect(mismatched).toMatchObject({ _tag: "AppResolveError", reason: "mismatch", detail: "provider" });
        expect(appliedPlans).toEqual([recorded]);
        expect(finalizations).toBe(0);

        const options = { providerId: plan.provider, yes: true };
        expect(yield* handle.destroy(options)).toMatchObject({
          outcome: "destroyed",
          servicesDestroyed: foreign ? [] : [web.name],
        });
        expect(appliedPlans).toEqual([]);
        expect([...containers]).toEqual([]);
        expect(finalizations).toBe(foreign ? 0 : 1);

        expect(yield* handle.destroy(options)).toMatchObject({
          outcome: "unchanged",
          servicesDestroyed: [],
        });
        expect(finalizations).toBe(foreign ? 0 : 1);
      }).pipe(
        Effect.provideService(RuntimeProviderRegistry, {
          ...harness.runtimeProviderRegistry,
          pruneAppliedPlan: () =>
            Effect.sync(() => ({ status: appliedPlans.pop() === undefined ? "kept" : "removed" })),
        }),
        Effect.provide(harness.layer),
        Effect.scoped,
      ),
    );
    expect(finalizations).toBe(1);
  },
);

test.each(["none", "stale", "running", "replacement"] as const)(
  "an app handle keeps its managed scope and worker on a record-only destroy retry (%s)",
  async (worker) => {
    const { layer, store, observed, harness } = await makeWorkerTeardownFixture({
      scope: "scoped",
      evidence: "inventory",
    });
    let finalizations = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const provider = yield* registry.select(plan.provider);
        const observedProvider = {
          ...provider,
          canCleanupOwnedResources: Effect.succeed(true),
          resourceOwnership: store.summary,
          list: () => Effect.succeed([]),
          listVolumes: () => Effect.succeed([]),
        };
        yield* Effect.gen(function* () {
          const { paths } = harness.globalAdmission;
          const roots = { ...paths.roots, platform: paths.platform };
          const recordPath = join(paths.hostProxyRunDir(app.id, app.root), "worker.json");
          const privateFileAccess = yield* PrivateFileAccessService;
          if (worker === "stale" || worker === "replacement") {
            const directory = dirname(recordPath);
            const stale = {
              appId: app.id,
              appRoot: app.root,
              providerId: plan.provider,
              protocolVersion: HOST_PROXY_WORKER_PROTOCOL_VERSION,
              transport: "unix-socket",
              socketPath: join(directory, "never-created.sock"),
              pid: 2_147_483_647,
              controlToken: "fixture-control",
              shimPath: join(directory, "fixture-shim"),
              startedAt: "2026-01-01T00:00:00Z",
              sessionId: "fixture-session",
              token: "fixture-token",
              configDigest: "fixture-config",
            } satisfies HostProxyWorkerRecord;
            yield* Effect.promise(async () => {
              await mkdir(directory, { recursive: true, mode: 0o700 });
              await writeFile(recordPath, JSON.stringify(stale), { mode: 0o600 });
            });
          }
          const shimArtifactPath = join(paths.roots.userDataRoot, "probe-shim");
          if (worker === "running" || worker === "replacement")
            yield* Effect.promise(() => Bun.write(shimArtifactPath, "#!/bin/sh\n"));
          const session =
            worker === "running"
              ? yield* Effect.acquireRelease(
                  startDetachedHostProxyWorker({
                    app,
                    plan,
                    paths: roots,
                    privateFileAccess,
                    shimArtifactPath,
                  }),
                  (owned) => Effect.promise(() => owned.close()),
                )
              : undefined;
          const record = yield* readWorkerRecord(app, roots);
          if (worker !== "none") expect(record?.sessionId).toBeDefined();
          const handle = yield* openManagedHandle(
            { plan, root: plan.root, app },
            Effect.gen(function* () {
              finalizations += 1;
              if (session !== undefined) yield* Effect.promise(() => session.close());
            }),
          );
          const options = { providerId: plan.provider, volumes: true, yes: true };

          expect((yield* store.summary(plan.root))?.appIds).toEqual([plan.id]);
          yield* handle.destroy(options);
          expect(yield* store.summary(plan.root)).toBeUndefined();
          expect(finalizations).toBe(0);
          expect((yield* readWorkerRecord(app, roots))?.sessionId).toBe(record?.sessionId);
          expect((yield* handle.destroy(options)).outcome).toBe("unchanged");
          expect(finalizations).toBe(0);
          expect((yield* readWorkerRecord(app, roots))?.sessionId).toBe(record?.sessionId);
          if (worker === "running" && record !== undefined)
            expect(yield* probeWorker(record, { requireSessionIdentity: true })).toBe("live");
          if (worker === "replacement" && record !== undefined) {
            const successor = yield* Effect.acquireRelease(
              startDetachedHostProxyWorker({ app, plan, paths: roots, privateFileAccess, shimArtifactPath }),
              (owned) => Effect.promise(() => owned.close()),
            );
            expect(successor.sessionId).not.toBe(record.sessionId);
            expect((yield* handle.destroy(options)).outcome).toBe("destroyed");
            expect(yield* readWorkerRecord(app, roots)).toBeUndefined();
            expect(finalizations).toBe(0);
          }
        }).pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...registry,
            resolveTeardownEvidence: (root, app) => resolveTeardownEvidence(root, [observedProvider], app),
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );
    expect(observed.nativeRemovals).toEqual([]);
    expect(finalizations).toBe(1);
    if (worker === "running")
      expect(
        await Bun.file(
          join(harness.globalAdmission.paths.hostProxyRunDir(app.id, app.root), "worker.json"),
        ).exists(),
      ).toBe(false);
  },
  20_000,
);
