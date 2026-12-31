import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataHelperImage } from "@lando/container-runtime/data-plane";
import { APP_LABEL } from "@lando/container-runtime/labels";
import * as BunDataMover from "@lando/data-mover/service";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import type { LiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import { makePodmanApiClient, layer as providerLayer } from "@lando/provider-lando";
import { RedactionService } from "@lando/redaction/service";
import { AbsolutePath, AppId, PortablePath, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  type LandoEvent,
  PathsService,
  RuntimeProvider,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import {
  makeAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import * as StateStoreLayer from "@lando/state-store/service";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect, Layer, Queue, Stream } from "effect";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const silentEvents = Layer.succeed(
  EventService,
  EventService.of({
    publish: () => Effect.void,
    subscribe: () => Stream.empty,
    subscribeQueue: Queue.unbounded<LandoEvent>(),
    waitFor: () => Effect.die("live snapshot test does not wait for events"),
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.die("live snapshot test does not wait for events"),
    query: () => Effect.succeed([]),
  }),
);

const nativeSnapshotsRequired =
  process.env.LANDO_GUIDE_E2E === "1" ||
  (process.env.CI === "true" && process.env.LANDO_PROVIDER_TEST_SUITE === "engine");

export const skipNativeSnapshot = (live: LiveProviderSocket | undefined) =>
  live === undefined && !nativeSnapshotsRequired;

export const snapshotFixture = Effect.fnUntraced(function* (live: LiveProviderSocket | undefined) {
  if (live === undefined)
    throw new TypeError("Native snapshots require an answering LANDO_TEST_PODMAN_SOCKET");
  const { socketPath } = live;
  const suffix = crypto.randomUUID();
  const preparationApp = AppId.make(`snaprt-prep-${suffix}`);
  const root = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "lando-vol-snapshot-roundtrip-"))),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );
  const paths = makeLandoPaths({
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    userConfRoot: join(root, "conf"),
    systemPluginRoot: join(root, "plugins"),
    env: {},
  });
  const stateStore = yield* StateStore.pipe(Effect.provide(StateStoreLayer.layerAt(paths.roots)));
  const api = makePodmanApiClient(socketPath);
  const send = api.request;
  if (!send) throw new TypeError("Missing Podman request client");
  const inspectImage = (id: string) => {
    const tag = `localhost/lando-volume-snapshot:${id.toLowerCase()}`;
    return send({ method: "GET", path: `/images/${encodeURIComponent(tag)}/json` });
  };
  const base = yield* RuntimeProvider.pipe(
    Effect.provide(
      providerLayer({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        socketPath,
        podmanApi: {
          ...api,
          // A first helper normally sweeps stale helpers across the shared engine.
          request: (input) => {
            if (!input.path.startsWith("/containers/json")) return send(input);
            const filter = decodeURIComponent(input.path);
            return filter.includes('"volume":') || filter.includes(`"${APP_LABEL}=${preparationApp}"`)
              ? send(input)
              : Effect.die(new RangeError("Only fixture-scoped container discovery is permitted"));
          },
        },
        appliedPlanState: makePluginStateStore(
          makeTestStateStore().service,
          AbsolutePath.make(join(root, "plans")),
          ownerOnlyFileAccess,
        ),
      }),
    ),
  );
  // Fresh apply may initialize the storage marker. Use an empty plan so this never starts
  // a service or creates an app volume, even when CI provides a brand-new Podman store.
  yield* base.apply(
    makeExecutableAppPlanFixture({
      id: preparationApp,
      root: AbsolutePath.make(root),
      provider: ProviderId.make(base.id),
      services: {},
      stores: [],
      networking: { perAppBridge: null },
    }),
    { reconcile: false },
  );
  const app = AppId.make(`snaprt-${suffix}`);
  const store = `snaprt-data-${suffix}`;
  const volume = { app, store };
  const appRoot = AbsolutePath.make(root);
  const plan = makeAppPlanFixture({
    id: app,
    name: String(app),
    slug: String(app),
    root: appRoot,
    provider: ProviderId.make(base.id),
    services: {},
    stores: [{ name: store, scope: "app", kind: "data" }],
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
  });
  const locate = base.locateVolume(volume, { metadataOnly: true });
  const { presence, coordinationKey, nativeName } = yield* locate;
  expect(presence).toBe("absent");
  const lock = { key: coordinationKey, name: nativeName, mode: "exclusive" } as const;
  // Pin the first generation our helper creates, never the latest occupant of the name.
  const generation = yield* Effect.cached(
    locate.pipe(
      Effect.map(({ identity }) => {
        if (identity?.ownerRoot !== appRoot) throw new RangeError(`Unverified owner of ${store}`);
        return identity.generation;
      }),
    ),
  );
  yield* Effect.addFinalizer(() =>
    withPhysicalVolumeLock(
      stateStore,
      lock,
      Effect.gen(function* () {
        const current = yield* locate;
        if (current.presence === "absent") return;
        expect(current.identity?.ownerRoot).toBe(appRoot);
        const expected = yield* generation;
        // Report leaks only after exact removal has had a chance to reclaim stale helpers.
        const holdersBeforeRemoval = yield* base.volumeHolders(volume);
        expect((yield* base.removeVolume(volume, expected)).outcome).toBe("removed");
        expect((yield* locate).presence).toBe("absent");
        expect(holdersBeforeRemoval).toEqual([]);
      }),
    ).pipe(Effect.orDie),
  );
  // Mounted helper runs need the owning plan; the fixture never starts an app.
  const provider = RuntimeProvider.of({
    ...base,
    run: (spec) =>
      base.run({ ...spec, owner: { ...spec.owner, app, plan } }).pipe(Effect.tap(() => generation)),
    runStream: (spec) => base.runStream({ ...spec, owner: { ...spec.owner, app, plan } }),
  });
  const helper = yield* provider.pullArtifact({ ref: dataHelperImage.ref, policy: "missing" });
  const write = (text: string) =>
    provider
      .run({
        image: helper.ref,
        command: ["sh", "-c", "cat > /data/payload"],
        mounts: [{ type: "volume", store, target: PortablePath.make("/data"), readOnly: false }],
        stdinStream: {
          async *[Symbol.asyncIterator]() {
            yield new TextEncoder().encode(text);
          },
        },
        remove: true,
      })
      .pipe(Effect.tap((result) => Effect.sync(() => expect(result.exitCode).toBe(0))));
  const read = provider
    .run({
      image: helper.ref,
      command: ["sh", "-c", "cat /data/payload"],
      mounts: [{ type: "volume", store, target: PortablePath.make("/data"), readOnly: true }],
      captureStdout: true,
      remove: true,
    })
    .pipe(Effect.map((result) => result.stdout));
  const mover = DataMover.pipe(
    Effect.provide(
      BunDataMover.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(StateStore, stateStore),
            silentEvents,
            RedactionService.layer,
            Layer.succeed(PathsService, PathsService.of(paths)),
            Layer.succeed(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                list: Effect.succeed([ProviderId.make(provider.id)]),
                select: () => Effect.succeed(provider),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return {
    provider,
    socketPath,
    app,
    appRoot,
    store,
    plan,
    volume,
    generation,
    lock,
    paths,
    stateStore,
    mover,
    helper,
    write,
    read,
    inspectImage,
  };
});
