import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listCheckpoints, publishCheckpoint } from "@lando/data-mover/checkpoints";
import { prepareConfirmedRecovery } from "@lando/data-mover/recovery-catalog";
import { ProviderId } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { planDestroy, previewDestroy } from "../../src/operations/destroy-preview.ts";
import { provisionBucketSpecForKey } from "../../src/operations/worktree-provision.ts";
import { readAppDataIdentity, recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { byTag } from "./destroy-progress-topology-support.ts";
import { appliedRoot, withBackup } from "./missing-root-backup-fixture.ts";

test.each([true, false])(
  "GC retains a missing folder's checkpoint until purge (snapshot still present: %s)",
  (available) =>
    withBackup(({ root, owner, app, info, archive, sidecar, mover, checkpoint, layer, events }) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* publishCheckpoint(checkpoint);
          if (!available) yield* Effect.promise(() => Promise.all([unlink(sidecar), unlink(archive)]));
          const prepared = yield* prepareAppsGc({ volumes: true }, { prune: true });
          expect(prepared.report.candidates).toMatchObject([
            {
              root,
              recovery: {
                checkpoints: [checkpoint.id],
                snapshots: available ? [{ id: info.id, store: "database" }] : [],
              },
            },
          ]);
          expect((yield* prepared.prune).roots).toMatchObject([{ root, outcome: "unchanged" }]);
          expect(yield* listCheckpoints(owner)).toHaveLength(1);
          const purge = yield* prepareAppsGc({ volumes: true, purgeSnapshots: true }, { prune: true });
          expect((yield* purge.prune).roots).toMatchObject([{ root, outcome: "destroyed" }]);
          expect(byTag(events, "pre-destroy")).toMatchObject([{ app: { id: app }, evidence: "snapshots" }]);
          expect(byTag(events, "post-destroy")).toMatchObject([{ app: { id: app }, outcome: "destroyed" }]);
          expect(
            byTag(events, "task.complete").filter(({ taskId }) => taskId.endsWith("snapshots")),
          ).toHaveLength(1);
          expect(yield* listCheckpoints(owner)).toEqual([]);
          expect(yield* mover.listSnapshots({ ownerKey: owner.ownerKey })).toEqual([]);
          expect(yield* Effect.promise(() => Bun.file(archive).exists())).toBe(false);
        }).pipe(Effect.provide(layer)),
      ),
    ),
);

test("a checkpoint held by interrupted GC is pending even while its manifest remains", () =>
  withBackup(({ root, owner, checkpoint, layer }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* publishCheckpoint(checkpoint);
        const before = (yield* prepareAppsGc()).report.candidates[0]?.recovery;
        if (!before) throw new Error("Missing recovery inventory");
        const journal = Bun.file(join((yield* PathsService).checkpointsDir, owner.ownerKey, "apps-gc.json"));
        const prepared = yield* prepareConfirmedRecovery(
          root,
          before.approval,
          Effect.promise(async () => !(await journal.exists())),
        );
        expect(yield* prepared.remove.pipe(Effect.flip)).toMatchObject({ operation: "purge-recovery" });
        const active = yield* publishCheckpoint({ ...checkpoint, id: randomUUID() });
        const current = (yield* prepareAppsGc()).report.candidates[0]?.recovery;
        expect(current).toMatchObject({ checkpoints: [active.id], pendingRemovals: [checkpoint.id] });
      }).pipe(Effect.provide(layer)),
    ),
  ));

test("backup approval follows the confirmed catalog, not the root's other resources", () =>
  withBackup(({ root, owner, app, info, directory, archive, checkpoint, layer }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const options = { volumes: true, purgeSnapshots: true };
        const prepared = yield* prepareAppsGc(options, { prune: true });
        const recovery = prepared.report.candidates.find((candidate) => candidate.root === root)?.recovery;
        if (recovery === undefined) throw new Error("No snapshot-only candidate");
        expect(recovery.checkpoints).toEqual([]);
        expect(recovery.snapshots.map(({ id }) => id)).toEqual([info.id]);
        yield* publishCheckpoint(checkpoint);
        expect((yield* prepared.prune).roots).toMatchObject([{ root, outcome: "retained" }]);
        const stale = yield* prepareAppsGc({}, { prune: true, approved: [recovery.approval] });
        expect((yield* stale.prune).unmatchedApprovals).toEqual([recovery.approval]);
        const scoped = yield* prepareAppsGc(
          { ...options, providerId: ProviderId.make("lando") },
          { prune: true },
        );
        expect((yield* scoped.prune).roots).toEqual([]);
        expect(yield* listCheckpoints(owner)).toHaveLength(1);
        const current = stale.report.candidates.find((candidate) => candidate.root === root)?.recovery;
        if (current === undefined) throw new Error("No current recovery inventory");
        const approve = prepareAppsGc({}, { prune: true, approved: [current.approval] });
        const reappeared = yield* approve;
        yield* Effect.promise(() => mkdir(root));
        expect((yield* reappeared.prune).roots).toMatchObject([{ root, outcome: "retained" }]);
        expect((yield* approve).report.candidates).toEqual([]);
        yield* Effect.promise(() => rm(root, { recursive: true }));
        yield* recordAppDataIdentity(owner, app);
        const unknown = join(directory, `${randomUUID()}.tar`);
        yield* Effect.promise(() => writeFile(unknown, "unclaimed"));
        const { registry, applied } = appliedRoot(owner, app);
        const mixed = yield* approve.pipe(Effect.provideService(RuntimeProviderRegistry, registry));
        expect(mixed.report.candidates).toMatchObject([{ root, appliedState: true }]);
        const result = yield* mixed.prune.pipe(Effect.provideService(RuntimeProviderRegistry, registry));
        expect(result.roots).toMatchObject([{ root, outcome: "destroyed" }]);
        expect(result.unmatchedApprovals).toEqual([]);
        expect(applied()).toBe(true);
        expect(yield* readAppDataIdentity(owner)).toMatchObject({ name: app });
        expect(yield* listCheckpoints(owner)).toEqual([]);
        expect(yield* Effect.promise(() => Bun.file(archive).exists())).toBe(false);
        expect(yield* Effect.promise(() => Bun.file(unknown).text())).toBe("unclaimed");
      }).pipe(Effect.provide(layer)),
    ),
  ));

test("provider-scoped GC can remove the app but not its backups", () =>
  withBackup(({ root, owner, app, archive, checkpoint, layer }) => {
    const { providerId, registry, applied } = appliedRoot(owner, app);
    return Effect.runPromise(
      Effect.gen(function* () {
        const published = yield* publishCheckpoint(checkpoint);
        const prepared = yield* prepareAppsGc(
          { providerId, volumes: true, purgeSnapshots: true },
          { prune: true },
        );
        expect(prepared.report.candidates).toMatchObject([{ root, appliedState: true }]);
        expect(prepared.report.candidates[0]?.recovery).toBeUndefined();
        expect((yield* prepared.prune).roots).toMatchObject([{ root, outcome: "destroyed" }]);
        expect(applied()).toBe(false);
        expect(yield* listCheckpoints(owner)).toEqual([published]);
        expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
      }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(layer)),
    );
  }));

test("a broken GC journal permits a retaining preview count but never a purge", () =>
  withBackup(({ root, owner, checkpoint, layer, archive }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* publishCheckpoint(checkpoint);
        const path = join((yield* PathsService).checkpointsDir, owner.ownerKey, "apps-gc.json");
        yield* Effect.promise(() => writeFile(path, "corrupt"));
        const preview = (purgeSnapshots: boolean) =>
          previewDestroy(planDestroy({ kind: "missing", path: root }, { purgeSnapshots }));
        expect((yield* preview(false)).inventory).toMatchObject({ checkpoints: "unknown", snapshots: 1 });
        expect(yield* preview(true).pipe(Effect.flip)).toMatchObject({ _tag: "DataTransferError" });
        const gc = yield* prepareAppsGc({ purgeSnapshots: true }, { prune: true });
        expect(gc.report.unreadableRecords).toMatchObject([{ kind: "recovery" }]);
        expect((yield* gc.prune).roots).toEqual([]);
        expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
      }).pipe(Effect.provide(layer)),
    ),
  ));

test("backup-only purge refuses unreadable worktree seed evidence before pre-destroy", () =>
  withBackup(({ owner, checkpoint, layer, archive, events }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const published = yield* publishCheckpoint(checkpoint);
        const bucket = yield* (yield* StateStore).open(provisionBucketSpecForKey(`${owner.ownerKey}.json`));
        yield* Effect.promise(() => Bun.write(bucket.path, "corrupt"));
        const gc = yield* prepareAppsGc({ purgeSnapshots: true }, { prune: true });
        expect((yield* gc.prune).roots).toMatchObject([
          { outcome: "failed", error: { _tag: "StateStoreError" } },
        ]);
        expect(byTag(events, "pre-destroy")).toEqual([]);
        expect(yield* listCheckpoints(owner)).toEqual([published]);
        expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
      }).pipe(Effect.provide(layer)),
    ),
  ));
