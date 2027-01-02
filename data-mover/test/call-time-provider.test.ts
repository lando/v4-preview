import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  APPLIED_STATE_VERSION,
  appliedPlanPath,
  makeAppliedPlanStore,
} from "@lando/container-runtime/applied-state";
import { runtimeProviderService } from "@lando/engine/runtime/bootstrap-layer-support";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  type VolumeSnapshotArtifact,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  PathsService,
  RuntimeProvider,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as StateStoreLayer from "@lando/state-store/service";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { layer as dataMoverLayer } from "../src/service.ts";
import * as BunDataMover from "./support.ts";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

const app = AppId.make("data-app");
const service = ServiceName.make("web");
const absolute = (path: string) => Schema.decodeUnknownSync(AbsolutePath)(path);

const silentEvents = Layer.succeed(
  EventService,
  EventService.of({
    publish: () => Effect.void,
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.never,
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  }),
);

const passthroughRedaction = RedactionService.layer;

describe("BunDataMover.layer call-time provider", () => {
  test.each([
    { scenario: "reports the newer receipt for an unbound transfer", newer: true, bound: false },
    { scenario: "exports through the readable renamed owner", newer: false, bound: false },
    { scenario: "exports through the verified idle owner", newer: false, bound: false, idle: true },
    {
      scenario: "streams through the verified idle owner",
      newer: false,
      bound: false,
      idle: true,
      read: true,
    },
    {
      scenario: "refuses to stream if idle preparation exposes a replacement engine",
      newer: false,
      bound: false,
      idle: true,
      read: true,
      replaced: true,
    },
    {
      scenario: "exports through the bound provider despite the unmatched receipt",
      newer: true,
      bound: true,
    },
  ])("$scenario", async ({ newer, bound, idle, read, replaced }) => {
    const dir = await mkdtemp(resolve(process.cwd(), ".tmp-volume-owner-"));
    const target = resolve(dir, "output");
    const providerId = idle ? "lando" : "docker";
    const engine = { fingerprint: `podman-storage-v1:${"a".repeat(64)}`, endpoint: "unix:///podman.sock" };
    const observedEngine = replaced
      ? { ...engine, fingerprint: `podman-storage-v1:${"b".repeat(64)}` }
      : engine;
    const plan = makeAppliedAppPlanFixture({
      valueModel: 1,
      id: AppId.make("new"),
      name: "Renamed app",
      slug: "new",
      root: absolute(dir),
      identity: { appRoot: absolute(dir), ownerKey: "owner", dataName: "old" },
      provider: ProviderId.make(providerId),
      services: {},
      ...(idle ? { engineIdentity: engine } : {}),
    });
    let running = false;
    const receipt = appliedPlanPath(dir, plan.id);
    const provider = RuntimeProvider.of({
      ...TestRuntimeProvider,
      id: plan.provider,
      ...(idle
        ? {
            getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
            ensureReady: Effect.sync(() => {
              running = true;
            }),
            readEngineIdentity: Effect.sync(() => (running ? observedEngine : undefined)),
          }
        : {}),
      exportVolume: (ref) =>
        (idle && !running) || replaced
          ? Stream.die("export reached an unverified store")
          : Stream.make(new TextEncoder().encode(ref.app)),
    });
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const state = yield* StateStore;
          const access = yield* PrivateFileAccessService;
          const scopedState = makePluginStateStore(state, absolute(dir), access);
          const store = makeAppliedPlanStore({ providerId, layout: "per-app" });
          yield* store.persistAppliedPlan(scopedState, plan);
          if (newer) {
            yield* Effect.promise(() =>
              writeFile(receipt, JSON.stringify({ version: APPLIED_STATE_VERSION + 1, data: null })),
            );
          }
          const registry = makeTestRuntimeProviderRegistry({
            list: Effect.succeed([plan.provider]),
            select: () => Effect.succeed(provider),
            appliedStateInventory: () => store.listAppliedPlans(scopedState, dir),
            readAppliedPlanStrict: ({ id }) => store.loadAppliedPlanStrict(scopedState, id),
          });
          const from = { _tag: "volume", app: AppId.make("old"), store: "data" } as const;
          return yield* Effect.flatMap(DataMover, (mover) => {
            if (read)
              return mover.read(from).pipe(
                Stream.runCollect,
                Effect.map((chunks) => Buffer.concat(chunks)),
              );
            return mover
              .transfer({ from, to: { _tag: "hostPath", path: absolute(target) }, overwrite: true })
              .pipe(Effect.flatMap(() => Effect.promise(() => readFile(target))));
          }).pipe(
            Effect.scoped,
            Effect.result,
            Effect.provideService(RuntimeProvider, bound ? provider : runtimeProviderService),
            Effect.provide(
              dataMoverLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(StateStore, state),
                    silentEvents,
                    passthroughRedaction,
                    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dir })),
                    Layer.succeed(RuntimeProviderRegistry, registry),
                  ),
                ),
              ),
            ),
          );
        }).pipe(Effect.provide(Layer.mergeAll(stateStoreLayer, PrivateFileAccessService.layer))),
      );
      if (newer && !bound) {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DataTransferError",
            cause: { _tag: "AppliedStateVersionError", path: receipt, appId: "new" },
          },
        });
      } else if (replaced) {
        expect(running).toBe(true);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DataTransferError", cause: { _tag: "AppPlacementError" } },
        });
      } else {
        expect(result).toMatchObject({ _tag: "Success", success: Buffer.from("old") });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["docker", "lando"] as const)(
    "a snapshot refuses an app recorded on another %s engine before reading the volume",
    async (providerId) => {
      const dir = await mkdtemp(resolve(process.cwd(), ".tmp-data-foreign-"));
      const managed = providerId === "lando";
      const engine = (value: string) => ({
        fingerprint: managed ? `podman-storage-v1:${value.repeat(64)}` : value,
        endpoint: managed ? "unix:///same/podman.sock" : `unix:///${value}/docker.sock`,
      });
      const plan: AppliedAppPlan & { readonly engineIdentity: { fingerprint: string; endpoint: string } } = {
        valueModel: 1,
        id: AppId.make("foreign"),
        name: "Foreign app",
        slug: "foreign",
        root: absolute(dir),
        identity: { appRoot: absolute(dir), ownerKey: "owner" },
        provider: ProviderId.make(providerId),
        services: {},
        routes: [],
        stores: [{ name: "data", scope: "app", kind: "data" }],
        fileSync: [],
        metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
        extensions: {},
        engineIdentity: engine("a"),
      };
      const observed: string[] = [];
      const provider = RuntimeProvider.of({
        ...TestRuntimeProvider,
        id: plan.provider,
        ...(managed
          ? { engineIdentity: engine("a"), readEngineIdentity: Effect.succeed(engine("b")) }
          : { engineIdentity: engine("b") }),
        exportVolume: () => {
          observed.push("exportVolume");
          return Stream.empty;
        },
      });
      try {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const state = yield* StateStore;
            const access = yield* PrivateFileAccessService;
            const scopedState = makePluginStateStore(state, absolute(dir), access);
            const store = makeAppliedPlanStore({ providerId, layout: "per-app" });
            yield* store.persistAppliedPlan(scopedState, plan);
            const registry = makeTestRuntimeProviderRegistry({
              list: Effect.succeed([plan.provider]),
              select: () => Effect.succeed(provider),
              appliedStateInventory: () => store.listAppliedPlans(scopedState, dir),
              readAppliedPlanStrict: ({ id }) => store.loadAppliedPlanStrict(scopedState, id),
            });
            return yield* Effect.flatMap(DataMover, (mover) =>
              mover.snapshot({ app: AppId.make("foreign"), store: "data" }),
            ).pipe(
              Effect.scoped,
              Effect.result,
              Effect.provide(
                dataMoverLayer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(StateStore, state),
                      silentEvents,
                      passthroughRedaction,
                      Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dir })),
                      Layer.succeed(RuntimeProviderRegistry, registry),
                    ),
                  ),
                ),
              ),
            );
          }).pipe(Effect.provide(Layer.mergeAll(stateStoreLayer, PrivateFileAccessService.layer))),
        );

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DataTransferError",
            cause: { _tag: "AppPlacementError" },
          },
        });
        if (!managed && result._tag === "Failure") {
          expect(result.failure.remediation).toContain("lando destroy --provider=docker --keep-data --yes");
        }
        expect(observed).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test.each(["none", "select", "appliedPlans", "data-id", "stale-service-id", "bound-volume"] as const)(
    "selects the app plan past an unrelated provider's %s failure instead of accepting the bootstrap stub",
    async (broken) => {
      const dir = await mkdtemp(resolve(process.cwd(), ".tmp-data-selected-"));
      const target = resolve(dir, "selected.txt");
      const plan: AppliedAppPlan = makeAppliedAppPlanFixture({
        valueModel: 1,
        id: broken === "data-id" || broken === "stale-service-id" ? AppId.make("renamed") : app,
        name: "Data app",
        slug: "data-app",
        root: absolute(dir),
        ...(broken === "data-id" || broken === "stale-service-id"
          ? { identity: { appRoot: absolute(dir), ownerKey: "owner", dataName: "data-app" } }
          : {}),
        provider: ProviderId.make("selected"),
        services: {},
      });
      const selected = RuntimeProvider.of({
        ...TestRuntimeProvider,
        id: "selected",
        appliedPlans: Effect.succeed([appliedPlanRecord(plan)]),
        capabilities: { ...TestRuntimeProvider.capabilities, ephemeralMounts: true, artifactPull: false },
        exportVolume: (ref) => {
          expect(ref.app).toBe(AppId.make("data-app"));
          return Stream.make(new TextEncoder().encode("registry-output"));
        },
        execStream: () =>
          Stream.make(
            { kind: "stdout" as const, chunk: new TextEncoder().encode("registry-output") },
            { exitCode: 0 },
          ),
      });
      const targets: Array<AppPlanBase | ProviderId | undefined> = [];
      const inventories: ProviderId[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed(
          broken === "none" || broken === "data-id" || broken === "stale-service-id"
            ? [ProviderId.make("selected")]
            : [ProviderId.make("broken"), ProviderId.make("selected")],
        ),
        appliedPlansFor: () => Effect.succeed([plan]),
        appliedStateInventory: (id) =>
          Effect.sync(() => {
            inventories.push(id);
            return { plans: id === plan.provider ? [plan] : [], unreadable: [] };
          }),
        readAppliedPlanStrict: ({ id, provider }) =>
          Effect.succeed(id === plan.id && provider === plan.provider ? plan : undefined),
        resolveAppliedPlan: () => Effect.succeed(plan),
        select: (target) => {
          const failure = new ProviderUnavailableError({
            providerId: "broken",
            operation: broken,
            message: "Unrelated provider is offline.",
            remediation: "Repair the unrelated provider.",
          });
          if (target === "broken")
            return broken === "select"
              ? Effect.fail(failure)
              : Effect.succeed({ ...TestRuntimeProvider, appliedPlans: Effect.fail(failure) });
          return Effect.sync(() => {
            targets.push(target);
            return selected;
          });
        },
      });
      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.flatMap(DataMover, (mover) =>
              mover.transfer({
                from:
                  broken === "data-id" || broken === "bound-volume"
                    ? { _tag: "volume", app, store: "original-data" }
                    : { _tag: "serviceCmd", app, service, command: ["export"] },
                to: { _tag: "hostPath", path: absolute(target) },
                overwrite: true,
              }),
            ),
          ).pipe(
            Effect.result,
            Effect.provideService(
              RuntimeProvider,
              broken === "bound-volume" ? selected : runtimeProviderService,
            ),
            Effect.provide(
              dataMoverLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    stateStoreLayer,
                    silentEvents,
                    passthroughRedaction,
                    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dir })),
                    Layer.succeed(RuntimeProviderRegistry, registry),
                  ),
                ),
              ),
            ),
          ),
        );
        if (broken === "stale-service-id") {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "DataTransferError", operation: "select" },
          });
          expect(targets.some((target) => typeof target !== "string" && target?.id === plan.id)).toBe(false);
          return;
        }
        expect(result._tag).toBe("Success");
        expect(await readFile(target, "utf8")).toBe("registry-output");
        if (broken === "bound-volume") {
          expect([...new Set(inventories)]).toEqual([plan.provider]);
          expect(targets).toEqual([]);
        } else
          expect(targets.some((target) => typeof target !== "string" && target?.id === plan.id)).toBe(true);
        expect(targets).not.toContain(undefined);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("discovers and removes orphan images through the call-time provider", async () => {
    const dir = await mkdtemp(resolve(process.cwd(), ".tmp-snapshot-call-time-"));
    const removed: string[] = [];
    const image: VolumeSnapshotArtifact = {
      ref: { provider: "selected", id: "legacy", digest: "sha256:legacy", sizeBytes: 1, format: "native" },
      createdAt: DateTime.makeUnsafe(0),
      labels: {},
    };
    const selected = RuntimeProvider.of({
      ...TestRuntimeProvider,
      id: "selected",
      listVolumeSnapshots: () => Effect.succeed([image]),
      removeVolumeSnapshot: (ref) =>
        Effect.sync(() => {
          removed.push(ref.id);
        }),
    });
    try {
      const found = await Effect.runPromise(
        Effect.gen(function* () {
          const mover = yield* DataMover;
          const images = yield* mover.findOrphanedSnapshots;
          yield* Effect.forEach(images, mover.removeOrphanedSnapshot);
          return images;
        }).pipe(
          Effect.provideService(RuntimeProvider, selected),
          Effect.provide(
            BunDataMover.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  stateStoreLayer,
                  silentEvents,
                  passthroughRedaction,
                  Layer.succeed(PathsService, PathsService.of(makeLandoPaths({ userDataRoot: dir }))),
                  Layer.succeed(RuntimeProvider, {
                    ...TestRuntimeProvider,
                    listVolumeSnapshots: () => Effect.die("construction stub used"),
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      expect(found).toEqual([image]);
      expect(removed).toEqual(["legacy"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("uses the RuntimeProvider provided at call time, not the construction stub", async () => {
    const dir = await mkdtemp(resolve(process.cwd(), ".tmp-data-mover-call-time-"));
    const target = resolve(dir, "out.txt");
    try {
      const stub = RuntimeProvider.of({
        ...TestRuntimeProvider,
        execStream: () => Stream.empty,
      });
      const selected = RuntimeProvider.of({
        ...TestRuntimeProvider,
        execStream: () =>
          Stream.fromIterable([
            { kind: "stdout" as const, chunk: new TextEncoder().encode("selected-output") },
            { exitCode: 0 },
          ]),
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "serviceCmd", app, service, command: ["export-db"] },
              to: { _tag: "hostPath", path: absolute(target) },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provideService(RuntimeProvider, selected),
          Effect.provide(
            BunDataMover.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  stateStoreLayer,
                  Layer.succeed(PathsService, PathsService.of(makeLandoPaths())),
                  Layer.succeed(RuntimeProvider, stub),
                  silentEvents,
                  passthroughRedaction,
                ),
              ),
            ),
          ),
        ),
      );

      expect(await readFile(target, "utf8")).toBe("selected-output");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
