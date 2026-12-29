import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  deleteCheckpoint,
  listCheckpoints,
  publishCheckpoint,
  resolveCheckpointRemoval,
  verifyCheckpointMember,
} from "@lando/data-mover/checkpoints";
import { AppCheckpointInfo } from "@lando/sdk/schema";
import { DataMover } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { store } from "./catalog-fixture.ts";
import { manifest, nativeSnapshot, otherStore, withCheckpoints } from "./checkpoint-catalog-fixture.ts";

test("version 1 manifests retain their pins and a version 1 retirement can finish", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const handle = yield* nativeSnapshot;
      const checkpoint = yield* manifest(handle);
      yield* publishCheckpoint(checkpoint);
      const path = join(f.paths.checkpointsDir, f.owner.ownerKey, checkpoint.id);
      const legacy = JSON.stringify({ version: 1, data: Schema.encodeSync(AppCheckpointInfo)(checkpoint) });
      yield* Effect.promise(() => writeFile(`${path}.json`, legacy));
      expect(yield* listCheckpoints(f.owner)).toEqual([checkpoint]);
      expect((yield* verifyCheckpointMember(checkpoint, handle)).checkpointRefs).toEqual([checkpoint.id]);

      yield* Effect.promise(() => writeFile(`${path}.removing.json`, legacy));
      yield* deleteCheckpoint(yield* resolveCheckpointRemoval(f.owner, checkpoint.id));
      expect(yield* listCheckpoints(f.owner)).toEqual([]);
      expect(f.artifacts.has(handle.id)).toBe(false);
      expect(yield* Effect.promise(() => Bun.file(`${path}.removing.json`).exists())).toBe(false);
    }),
  ));

test("newer manifests stay in place and prevent snapshot removal", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const handle = yield* nativeSnapshot;
      const checkpoint = yield* publishCheckpoint(yield* manifest(handle));
      const file = join(f.paths.checkpointsDir, f.owner.ownerKey, `${checkpoint.id}.json`);
      const newer = JSON.stringify({ version: 3, data: {} });
      yield* Effect.promise(() => writeFile(file, newer));
      expect(yield* listCheckpoints(f.owner).pipe(Effect.flip)).toMatchObject({
        cause: { reason: "newer-version", storedVersion: 3, supportedVersion: 2 },
      });
      const mover = yield* DataMover;
      expect(yield* mover.removeSnapshot(handle).pipe(Effect.flip)).toMatchObject({
        _tag: "DataTransferError",
      });
      expect(f.artifacts.has(handle.id)).toBe(true);
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(newer);
    }),
  ));

test("a mixed checkpoint never presents the archive subtotal as the complete size", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const mover = yield* DataMover;
      const copy = yield* Effect.scoped(mover.snapshot(otherStore, { volumeSnapshot: "copy" }));
      const native = yield* nativeSnapshot;
      const published = yield* publishCheckpoint(yield* manifest(copy, [native]));
      expect(published.archiveBytes).toBeUndefined();
      expect(yield* listCheckpoints(f.owner)).toEqual([published]);
    }),
  ));

test("publication retry recovers the recorded size but retirement requires the exact manifest", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const mover = yield* DataMover;
      const copy = yield* Effect.scoped(mover.snapshot(store, { volumeSnapshot: "copy" }));
      const draft = yield* manifest(copy);
      const published = yield* publishCheckpoint(draft);
      expect(published.archiveBytes).toBeGreaterThan(0);
      expect(yield* publishCheckpoint(draft)).toEqual(published);
      expect(yield* publishCheckpoint({ ...draft, archiveBytes: 0 }).pipe(Effect.flip)).toMatchObject({
        reason: "manifest-mismatch",
      });
      expect(yield* deleteCheckpoint(draft).pipe(Effect.flip)).toMatchObject({ reason: "manifest-mismatch" });
      expect(yield* listCheckpoints(f.owner)).toEqual([published]);
    }),
  ));
