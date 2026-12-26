import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  databaseMigrationUnsettled,
  recordDatabaseMigration,
  settleDatabaseMigration,
} from "../src/database-migration.ts";
import { makeTestStateStore } from "../src/testing.ts";
import { withPhysicalVolumeLock } from "../src/volume-lock.ts";

const nativeName = "lando-demo--database--data";
const volume = (endpoint: string) => ({
  nativeName,
  coordinationKey: JSON.stringify([endpoint, nativeName]),
});
const here = volume("endpoint:unix:///run/podman.sock");
const elsewhere = volume("endpoint:unix:///run/docker.sock");

const fixture = () => {
  const store = makeTestStateStore().service;
  const held = (write: typeof recordDatabaseMigration, target: ReturnType<typeof volume>): Promise<void> =>
    Effect.runPromise(
      withPhysicalVolumeLock(
        store,
        { key: target.coordinationKey, name: nativeName, mode: "exclusive" },
        write(store, target),
      ),
    );
  return {
    store,
    record: (target: ReturnType<typeof volume>) => held(recordDatabaseMigration, target),
    settle: (target: ReturnType<typeof volume>) => held(settleDatabaseMigration, target),
    unsettled: () => Effect.runPromise(databaseMigrationUnsettled(store, nativeName)),
  };
};

test("a change stays recorded until a start settles it", async () => {
  const f = fixture();
  expect(await f.unsettled()).toBe(false);
  await f.record(here);
  await f.record(here);
  expect(await f.unsettled()).toBe(true);
  await f.settle(here);
  expect(await f.unsettled()).toBe(false);
  await f.settle(here);
  expect(await f.unsettled()).toBe(false);
});

test("settling a volume on one engine keeps the record of the same name on another", async () => {
  const f = fixture();
  await f.record(elsewhere);
  await f.record(here);
  await f.settle(here);
  expect(await f.unsettled()).toBe(true);
  await f.settle(elsewhere);
  expect(await f.unsettled()).toBe(false);
});

test("refuses to record a migration without the volume's exclusive lock", async () => {
  const f = fixture();
  await expect(Effect.runPromise(recordDatabaseMigration(f.store, here))).rejects.toThrow();
  expect(await f.unsettled()).toBe(false);
});
