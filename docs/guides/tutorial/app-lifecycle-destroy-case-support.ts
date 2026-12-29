import { expect } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  type AppCheckpointInfo,
  DestroyPreview,
  SNAPSHOT_INFO_VERSION,
  type SnapshotInfo,
  planAppIdentity,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodePreview = Schema.decodeUnknownSync(DestroyPreview, { onExcessProperty: "error" });

export const previewDestroy = (context: ScenarioContext) =>
  Effect.fnUntraced(function* (command: string) {
    const run = yield* context.runCli(`lando ${command} --dry-run --format=json`);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    expect(run.events.map((event) => event._tag)).not.toContain("pre-destroy");
    expect(run.events.some((event) => event._tag.startsWith("cli-"))).toBe(false);
    return decodePreview(decode(run.stdout).result);
  });

export const previewCatalogs = Effect.fnUntraced(function* (context: ScenarioContext) {
  const app = yield* context.fixtures.use("app-lifecycle-demo");
  const root = AbsolutePath.make(yield* Effect.promise(() => realpath(app)));
  const owner = planAppIdentity({ root });
  const paths = makeLandoPaths({ userDataRoot: join(context.testDir, "host", "data") });
  const id = "11111111-1111-4111-8111-111111111111";
  const store = { app: "app-lifecycle-demo", store: "database" };
  const createdAt = "2026-01-01T00:00:00.000Z";
  const member = {
    owner,
    id: "member",
    store,
    createdAt,
    digest: "digest",
    sizeBytes: 7,
    checkpointRefs: [id],
  } satisfies typeof SnapshotInfo.Encoded;
  const checkpoint = (snapshotId: string): typeof AppCheckpointInfo.Encoded => ({
    owner,
    id,
    createdAt,
    dataName: store.app,
    recoveryReason: "manual",
    members: [
      { service: "db", store: store.store, handle: { ownerKey: owner.ownerKey, id: snapshotId, store } },
    ],
  });
  const sidecar = join(paths.ownerSnapshotsDir(owner.ownerKey), store.store, `${member.id}.json`);
  const manifest = join(paths.checkpointsDir, owner.ownerKey, `${id}.json`);
  const snapshotBytes = JSON.stringify({ version: SNAPSHOT_INFO_VERSION, data: member });
  const checkpointBytes = JSON.stringify({ version: 2, data: checkpoint(member.id) });
  const preview = previewDestroy(context);
  const inventory = Effect.fnUntraced(function* () {
    const result = yield* preview("destroy");
    expect(result.actions).toMatchObject({ snapshots: "keep", checkpoints: "keep" });
    return result.inventory;
  });
  const refusePurge = Effect.fnUntraced(function* (operation: string) {
    for (const flag of ["--dry-run", "--yes"]) {
      const purge = yield* context.runCli(`lando destroy --purge ${flag} --format=json`);
      expect(purge.exitCode, purge.stdout).toBe(1);
      expect(decode(purge.stdout).error).toMatchObject({ _tag: "DataTransferError", operation });
    }
  });
  yield* Effect.promise(() => Bun.write(sidecar, snapshotBytes));
  yield* Effect.promise(() => Bun.write(manifest, checkpointBytes));
  const healthy = yield* inventory();
  expect(healthy).toMatchObject({ snapshots: 1, checkpoints: 1 });

  const mismatched = JSON.stringify({ version: 2, data: checkpoint("other-member") });
  const newer = JSON.stringify({ version: SNAPSHOT_INFO_VERSION + 1, data: member });
  for (const [file, bad, good, operation, counts] of [
    [manifest, mismatched, checkpointBytes, "checkpoint-read", { snapshots: 1, checkpoints: 1 }],
    [manifest, "{", checkpointBytes, "checkpoint-read", { snapshots: 1, checkpoints: "unknown" }],
    [sidecar, newer, snapshotBytes, "read-sidecar", { snapshots: "unknown", checkpoints: 1 }],
  ] as const) {
    yield* Effect.promise(() => Bun.write(file, bad));
    expect(yield* inventory()).toEqual({ ...healthy, ...counts });
    const plain = yield* context.runCli("lando destroy --keep-data --dry-run");
    expect(plain.exitCode, plain.stderr).toBe(0);
    expect(plain.stdout).toContain(`snapshots: ${counts.snapshots}`);
    expect(plain.stdout).toContain(`checkpoints: ${counts.checkpoints}`);
    const retain = yield* context.runCli("lando destroy --keep-data --yes --format=json");
    expect(retain.exitCode, retain.stdout).toBe(0);
    yield* refusePurge(operation);
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(bad);
    yield* Effect.promise(() => Bun.write(file, good));
  }
  const retirement = join(paths.checkpointsDir, owner.ownerKey, `${id}.removing.json`);
  yield* Effect.promise(() => Bun.write(retirement, "{"));
  yield* refusePurge("checkpoint-read");
  expect(yield* inventory()).toEqual(healthy);

  // Directories at record paths force read failures even for a privileged test process.
  yield* Effect.promise(() => mkdir(join(dirname(sidecar), "unreadable.json")));
  expect(yield* inventory()).toEqual({ ...healthy, snapshots: "unknown" });
  yield* Effect.promise(() => mkdir(join(dirname(manifest), "22222222-2222-4222-8222-222222222222.json")));
  expect(yield* inventory()).toEqual({ ...healthy, snapshots: "unknown", checkpoints: "unknown" });
});
