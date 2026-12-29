import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  SNAPSHOT_STORE_LABEL,
  STORE_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "@lando/container-runtime/labels";
import { IdleRuntimeGuard } from "@lando/container-runtime/runtime-provider";
import { snapshotStoreIdentity } from "@lando/data-mover/snapshot-paths";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, ProviderId, type SnapshotInfo, planAppIdentity } from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { provisionBucketSpecForKey } from "../../src/operations/worktree-provision.ts";
import { readAppDataIdentity, recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { byTag } from "./destroy-progress-topology-support.ts";
import { appliedRoot, withBackup } from "./missing-root-backup-fixture.ts";

const providerId = ProviderId.make("lando");
const engine = { fingerprint: "recording", endpoint: "unix:///recording" };
const nativeRef = ({ id, digest, sizeBytes }: SnapshotInfo) =>
  ({ provider: providerId, engine, id, digest, sizeBytes, format: "native" }) as const;

const unavailable = (operation: string) =>
  new ProviderUnavailableError({
    providerId,
    operation,
    message: "Recording runtime unavailable.",
    remediation: "Check the recording runtime.",
  });

const idleRecorder: RuntimeProviderShape = {
  ...TestRuntimeProvider,
  id: providerId,
  capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native" },
  getStatus: Effect.succeed({ state: "idle" }),
  ensureReady: Effect.die("No valid backup approval"),
  listVolumeSnapshots: () => Effect.die("Cannot list images before successful preflight"),
  inspectVolumeSnapshot: () => Effect.die("Cannot inspect images before successful preflight"),
};

test.each(["backup approval", "mixed approval", "mixed purge"] as const)(
  "native %s retries failed idle admission once for two images with unchanged approval",
  (scenario) =>
    withBackup(async (f) => {
      const snapshots = [f.info, { ...f.info, id: randomUUID(), digest: sha256Hex("another") }];
      await unlink(f.archive);
      for (const info of snapshots) await f.writeSnapshot({ ...info, native: nativeRef(info) });
      const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(f.layer)));
      const labels = {
        [APP_LABEL]: f.app,
        [APP_ROOT_LABEL]: f.root,
        [STORE_LABEL]: f.info.store.store,
        [PROVIDER_LABEL]: providerId,
        [SNAPSHOT_STORE_LABEL]: await Effect.runPromise(snapshotStoreIdentity({ paths })),
        [VOLUME_SNAPSHOT_LABEL]: "TRUE",
      };
      const images = new Map(
        snapshots.map((info) => [
          info.id,
          {
            ref: nativeRef(info),
            createdAt: info.createdAt,
            labels: { ...labels, [SNAPSHOT_ID_LABEL]: info.id },
          },
        ]),
      );
      let running = false;
      let admissions = 0;
      const provider: RuntimeProviderShape = {
        ...idleRecorder,
        getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
        ensureReady: Effect.gen(function* () {
          admissions++;
          if (admissions === 1) return yield* unavailable("ensureReady");
          running = true;
        }),
        listVolumeSnapshots: () =>
          running
            ? Effect.succeed([...images.values()])
            : Effect.die("An idle engine cannot list snapshot images"),
        inspectVolumeSnapshot: (ref) =>
          Effect.succeed({ engine, status: images.has(ref.id) ? ("present" as const) : ("absent" as const) }),
        removeVolumeSnapshot: (ref, options) =>
          Effect.sync(() => {
            expect(options).toEqual({ startRuntime: false, expectedEngine: engine });
            expect(images.delete(ref.id)).toBe(true);
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: (id) =>
          Effect.succeed(
            id === providerId
              ? provider
              : {
                  ...TestRuntimeProvider,
                  id: "docker",
                  ensureReady: Effect.die("The changed default does not own this backup"),
                },
          ),
        observeRuntime: Effect.sync(() => [
          {
            providerId,
            runtimeObservation: { state: running ? ("running" as const) : ("idle" as const) },
            appliedPlans: [],
            services: [],
            volumes: [],
          },
        ]),
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          if (scenario !== "backup approval") yield* recordAppDataIdentity(f.owner, f.app);
          const listed = yield* prepareAppsGc();
          const approval = listed.report.candidates[0]?.recovery?.approval;
          if (!approval) throw new Error("Missing backup");
          const prepare =
            scenario === "mixed purge"
              ? prepareAppsGc({ volumes: true, purgeSnapshots: true }, { prune: true })
              : prepareAppsGc({}, { prune: true, approved: [approval] });
          const first = yield* prepare;
          expect(admissions).toBe(0);
          const cold = yield* first.prune;
          expect(cold.roots).toMatchObject([{ outcome: "retained", confirmed: true }]);
          expect(admissions).toBe(1);
          expect(byTag(f.events, "pre-destroy")).toEqual([]);
          expect(images.size).toBe(2);
          expect(yield* Effect.promise(() => Bun.file(f.sidecar).exists())).toBe(true);
          const retry = yield* prepare;
          expect(retry.report.candidates[0]?.recovery?.approval).toBe(approval);
          const retried = yield* retry.prune;
          expect(retried.roots).toMatchObject([{ outcome: "destroyed" }]);
          expect(admissions).toBe(2);
          expect(images.size).toBe(0);
          expect(yield* Effect.promise(() => Bun.file(f.sidecar).exists())).toBe(false);
          expect((yield* readAppDataIdentity(f.owner))?.name).toBe(
            scenario === "mixed approval" ? f.app : undefined,
          );
        }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(f.layer)),
      );
    }),
);

test("a failed backup startup leaves that root intact and purge removes the next folder's archive", () =>
  withBackup(async (f) => {
    const first = planAppIdentity({ root: AbsolutePath.make(join(dirname(f.root), "first-app")) });
    const sidecar = await f.writeSnapshot({ ...f.info, owner: first, native: nativeRef(f.info) });
    const registry = makeTestRuntimeProviderRegistry({
      select: () => Effect.succeed({ ...idleRecorder, ensureReady: Effect.fail(unavailable("ensureReady")) }),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* recordAppDataIdentity(first, f.app);
        const prepared = yield* prepareAppsGc({ volumes: true, purgeSnapshots: true }, { prune: true });
        expect((yield* prepared.prune).roots).toMatchObject([
          { root: first.appRoot, outcome: "retained" },
          { root: f.root, outcome: "destroyed" },
        ]);
        expect(yield* readAppDataIdentity(first)).toMatchObject({ name: f.app });
        expect(yield* Effect.promise(() => Bun.file(sidecar).exists())).toBe(true);
        expect(yield* Effect.promise(() => Bun.file(f.archive).exists())).toBe(false);
      }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(f.layer)),
    );
  }));

test.each(["uninstalled", "failed status", "lost before launch", "still idle", "lost status"] as const)(
  "backup approval retains the catalog before events when the owner is %s",
  (state) =>
    withBackup(async (f) => {
      await unlink(f.archive);
      await f.writeSnapshot({ ...f.info, native: nativeRef(f.info) });
      let admissions = 0;
      let waitingForLaunch = false;
      const provider: RuntimeProviderShape = {
        ...idleRecorder,
        isAvailable: Effect.succeed(state !== "uninstalled"),
        getStatus: Effect.suspend(() =>
          state === "failed status" ||
          (waitingForLaunch && state === "lost before launch") ||
          (admissions > 0 && state === "lost status")
            ? Effect.fail(unavailable("getStatus"))
            : Effect.succeed({ state: "idle" as const }),
        ),
        ensureReady: Effect.gen(function* () {
          waitingForLaunch = true;
          yield* (yield* IdleRuntimeGuard) ?? Effect.void;
          admissions++;
        }),
      };
      const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) });
      await Effect.runPromise(
        Effect.gen(function* () {
          const recovery = (yield* prepareAppsGc()).report.candidates[0]?.recovery;
          if (!recovery) throw new Error("Missing backup");
          const prepared = yield* prepareAppsGc({}, { prune: true, approved: [recovery.approval] });
          expect((yield* prepared.prune).roots).toMatchObject([{ outcome: "retained" }]);
          expect(admissions).toBe(state === "still idle" || state === "lost status" ? 1 : 0);
          expect(byTag(f.events, "pre-destroy")).toEqual([]);
          expect((yield* prepareAppsGc()).report.candidates[0]?.recovery).toEqual(recovery);
        }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(f.layer)),
      );
    }),
);

test("a native backup grants no startup before fresh approval, folder and seed checks", () =>
  withBackup(async (f) => {
    await unlink(f.archive);
    await f.writeSnapshot({ ...f.info, native: nativeRef(f.info) });
    const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(idleRecorder) });
    await Effect.runPromise(
      Effect.gen(function* () {
        const plain = yield* prepareAppsGc({ yes: true, volumes: true }, { prune: true });
        const approval = plain.report.candidates[0]?.recovery?.approval;
        if (!approval) throw new Error("Missing backup");
        expect((yield* plain.prune).roots).toMatchObject([{ outcome: "unchanged" }]);
        const intent = { prune: true, approved: [approval] };
        const excluded = yield* prepareAppsGc({ providerId }, intent);
        expect((yield* excluded.prune).unmatchedApprovals).toEqual([approval]);
        const stale = yield* prepareAppsGc({}, intent);
        yield* Effect.promise(() => f.writeSnapshot({ ...f.info, native: nativeRef(f.info), label: "new" }));
        expect((yield* stale.prune).roots).toMatchObject([{ outcome: "retained" }]);
        expect((yield* (yield* prepareAppsGc({}, intent)).prune).unmatchedApprovals).toEqual([approval]);
        const purge = prepareAppsGc({ purgeSnapshots: true }, { prune: true });
        const invalid = { ...nativeRef(f.info), sizeBytes: f.info.sizeBytes + 1 };
        yield* Effect.promise(() => f.writeSnapshot({ ...f.info, native: invalid }));
        expect((yield* (yield* purge).prune).roots).toMatchObject([{ outcome: "retained" }]);
        yield* Effect.promise(() => f.writeSnapshot({ ...f.info, native: nativeRef(f.info) }));
        const seed = yield* (yield* StateStore).open(provisionBucketSpecForKey(`${f.owner.ownerKey}.json`));
        yield* Effect.promise(() => Bun.write(seed.path, "corrupt"));
        expect((yield* (yield* purge).prune).roots).toMatchObject([{ error: { _tag: "StateStoreError" } }]);
        yield* Effect.promise(() => unlink(seed.path));
        const restored = yield* purge;
        yield* Effect.promise(() => mkdir(f.root));
        expect((yield* restored.prune).roots).toMatchObject([{ outcome: "retained" }]);
        expect(byTag(f.events, "pre-destroy")).toEqual([]);
      }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(f.layer)),
    );
  }));

test("mixed purge keeps the entire root when launch reveals unconfirmed app holdings", () =>
  withBackup(async (f) => {
    await unlink(f.archive);
    await f.writeSnapshot({ ...f.info, native: nativeRef(f.info) });
    const { plan } = appliedRoot(f.owner, f.app);
    let running = false;
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () =>
        Effect.succeed({
          ...idleRecorder,
          getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
          ensureReady: Effect.sync(() => {
            running = true;
          }),
        }),
      observeRuntime: Effect.sync(() => [
        {
          providerId,
          runtimeObservation: { state: running ? ("running" as const) : ("idle" as const) },
          appliedPlans: running ? [plan] : [],
          services: [],
          volumes: [],
        },
      ]),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* recordAppDataIdentity(f.owner, f.app);
        const prepared = yield* prepareAppsGc({ volumes: true, purgeSnapshots: true }, { prune: true });
        expect(running).toBe(false);
        expect((yield* prepared.prune).roots).toMatchObject([{ outcome: "retained" }]);
        expect(running).toBe(true);
        expect(byTag(f.events, "pre-destroy")).toEqual([]);
        expect(yield* readAppDataIdentity(f.owner)).toMatchObject({ name: f.app });
        expect(yield* Effect.promise(() => Bun.file(f.sidecar).exists())).toBe(true);
      }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(f.layer)),
    );
  }));
