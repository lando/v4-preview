import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { snapshotArchivePath } from "@lando/data-mover/snapshot-paths";
import type { AppCheckpointListResult } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  createAppCheckpoint,
  listAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";
import {
  beforeDeclaration,
  busy,
  busyFile,
  file,
  path,
  savedSqliteFile,
} from "./checkpoint-sqlite-fixture.ts";

const conflict = {
  _tag: "AppCheckpointConflictError",
  reason: "overlapping-stores",
  message: expect.stringContaining(storeA),
};

test.each([{}, { services: [peer] }, { stores: [storeA, file] }, { stores: [storeA] }])(
  "capture refuses the entire SQLite volume before suspension (%p)",
  (selection) =>
    withApp(async ({ faults, provide, runtimes, list, snapshots, exports }) => {
      const before = await runtimes();
      faults.denySuspend = true;
      const result = await Effect.runPromise(provide(createAppCheckpoint(selection)).pipe(Effect.flip));
      expect(result).toMatchObject({ ...conflict, remediation: expect.stringContaining(`--store ${file}`) });
      expect(result.message).toContain(path);
      expect(result.remediation).not.toContain(`--store ${storeA}`);
      expect(await list()).toEqual({ checkpoints: [] });
      expect(await snapshots()).toEqual([]);
      expect(exports).toEqual([]);
      expect(await runtimes()).toEqual(before);
    }, "sqlite-on-volume"),
);

test("an unsupported SQLite subpath still protects the volume without suggesting a file capture", () =>
  withApp(async ({ faults, provide }) => {
    faults.denySuspend = true;
    const result = await Effect.runPromise(
      provide(createAppCheckpoint({ stores: [storeA] })).pipe(Effect.flip),
    );
    expect(result).toMatchObject(conflict);
    expect(result.remediation).toContain(path);
    expect(result.remediation).not.toContain(`--store ${file}`);
  }, "sqlite-subpath"));

test.each(["capture", "restore", "restore without backup"] as const)(
  "direct SQLite %s still refuses a volume subpath before suspending holders",
  (operation) =>
    withApp(async ({ applied, faults, provide, runtimes, snapshots }) => {
      const before = await runtimes();
      faults.denySuspend = true;
      const saved = await Effect.runPromise(provide(savedSqliteFile(applied)));
      const failure =
        operation === "capture"
          ? await Effect.runPromise(provide(createAppCheckpoint({ stores: [file] })).pipe(Effect.flip))
          : await Effect.runPromise(
              provide(
                restoreAppCheckpoint({
                  reference: saved.id,
                  noSnapshot: operation === "restore without backup",
                }),
              ).pipe(Effect.flip),
            );
      expect(failure).toMatchObject({
        _tag: "SqlRecoveryUnavailableError",
        service: alpha,
        reason: expect.stringContaining("subpath"),
      });
      expect(await runtimes()).toEqual(before);
      expect(await snapshots()).toMatchObject([{ checkpointRefs: [saved.id] }]);
    }, "sqlite-subpath"),
);

test("file-only capture still waits for the SQLite command lock before suspending holders", () =>
  withApp(async ({ applied, faults, provide, snapshots, runtimes }) => {
    const before = await runtimes();
    faults.denySuspend = true;
    const result = await Effect.runPromise(
      provide(createAppCheckpoint({ stores: [file] }).pipe(busyFile(applied))).pipe(Effect.flip),
    );
    expect(result).toMatchObject({ _tag: "SqlRecoveryUnavailableError", cause: busy });
    expect(await snapshots()).toEqual([]);
    expect(await runtimes()).toEqual(before);
  }, "sqlite-on-volume"));

test.each([false, true])(
  "a legacy SQLite volume cannot be restored even when idle (noSnapshot: %s)",
  (noSnapshot) =>
    withApp(async ({ applied, faults, provide, runtimes, snapshots, exports, list }) => {
      const checkpoint = await Effect.runPromise(provide(beforeDeclaration(applied, [storeA])));
      const before = await runtimes();
      faults.denySuspend = true;
      const input = { reference: checkpoint.id, noSnapshot };
      const restore = restoreAppCheckpoint(input);
      for (const operation of [
        restore,
        restore.pipe(busyFile(applied)),
        restoreAppCheckpoint({ ...input, services: [peer] }),
      ]) {
        const result = await Effect.runPromise(provide(operation).pipe(Effect.flip));
        expect(result).toMatchObject(conflict);
        expect(result.message).toContain(path);
        expect(result.remediation).toContain(`--store ${file}`);
        expect(result.remediation).toContain("--service");
      }
      expect((await snapshots()).map(({ id }) => id)).toEqual(
        checkpoint.members.map(({ handle }) => handle.id),
      );
      expect((await list()).checkpoints.map(({ id }) => id)).toEqual([checkpoint.id]);
      expect(exports.map(({ store }) => store)).toEqual([storeA]);
      expect(await runtimes()).toEqual(before);
    }, "sqlite-on-volume"),
);

test.each(["sqlite-on-volume", "sqlite-subpath"] as const)(
  "offline listing warns about the backing volume and keeps legacy members pinned until removal (%s)",
  (layout) =>
    withApp(async ({ applied, provide, snapshots, list }) => {
      const checkpoint = await Effect.runPromise(provide(beforeDeclaration(applied, [storeA])));
      const result: AppCheckpointListResult = await Effect.runPromise(
        provide(
          Effect.flatMap(RuntimeProviderRegistry, (registry) =>
            listAppCheckpoints().pipe(
              Effect.provideService(RuntimeProviderRegistry, {
                ...registry,
                select: () => Effect.die("Listing must not start a provider."),
                resolveAppliedPlan: () => Effect.die("Listing must not inspect live workloads."),
              }),
            ),
          ),
        ),
      );
      expect(result.checkpoints).toMatchObject([
        { id: checkpoint.id, restoreIssue: { reason: "overlapping-stores" } },
      ]);
      const message = result.checkpoints[0]?.restoreIssue?.message;
      expect(message).toContain(storeA);
      expect(message).toContain(path);
      expect(message).toContain(file);
      const refusal = await Effect.runPromise(
        provide(restoreAppCheckpoint({ reference: checkpoint.id })).pipe(Effect.flip),
      );
      expect(message).toContain(refusal.remediation);
      expect(await snapshots()).toMatchObject([{ checkpointRefs: [checkpoint.id] }]);
      await Effect.runPromise(provide(removeAppCheckpoint({ reference: checkpoint.id })));
      expect(await list()).toEqual({ checkpoints: [] });
      expect(await snapshots()).toEqual([]);
    }, layout),
);

test("unrelated stores can be captured and restored, but even an unselected SQLite volume must verify", () =>
  withApp(async ({ applied, faults, provide, snapshots, paths, exports }) => {
    const checkpoint = await Effect.runPromise(provide(beforeDeclaration(applied, [storeA, storeB])));
    const saved = await Effect.runPromise(provide(createAppCheckpoint({ stores: [storeB] })));
    expect(saved.members.map(({ store }) => store)).toEqual([storeB]);
    const restore = restoreAppCheckpoint({ reference: checkpoint.id, services: [beta] });
    const restored = await Effect.runPromise(provide(restore));
    expect(restored.restored).toEqual([storeB]);
    expect(restored.recovery?.members.map(({ store }) => store)).toEqual([storeB]);
    expect(exports.slice(2)).toEqual([
      { store: storeB, running: [alpha, peer] },
      { store: storeB, running: [alpha, peer] },
    ]);
    const excluded = (await snapshots()).find(({ store }) => store.store === storeA);
    if (excluded === undefined) throw new Error("Missing original volume snapshot.");
    await writeFile(await Effect.runPromise(snapshotArchivePath(paths, excluded)), "corrupt");
    faults.denySuspend = true;
    const failure = await Effect.runPromise(provide(restore).pipe(Effect.flip));
    expect(failure).toMatchObject({ reason: "member-integrity" });
  }, "sqlite-on-volume"));
