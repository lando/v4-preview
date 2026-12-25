import { expect, test } from "bun:test";
import type { AbsolutePath } from "@lando/sdk/schema";
import type { RuntimeProviderShape, VolumeArchiveImportSpec } from "@lando/sdk/services";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Stream } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { tarArchive } from "./tar-fixture.ts";

const newData = tarArchive([{ name: "PG_VERSION", data: "18" }]);

/** A volume whose generation the test can change, replaced only by an import that commits. */
const volumeAt = (coordinationKey: string, ownerRoot: AbsolutePath) => {
  const location = { coordinationKey, nativeName: store.store };
  const state = { generation: "generation-1", contents: "old", operation: "" };
  const locateVolume: RuntimeProviderShape["locateVolume"] = () =>
    Effect.sync(() => ({
      ...location,
      presence: "present",
      identity: { ...location, generation: state.generation, ownerRoot, origin: "created" },
    }));
  return { state, locateVolume };
};

const fixture = (body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) =>
  withCatalog(async (catalog) => body(await setup(catalog)));

const setup = async (catalog: Parameters<Parameters<typeof withCatalog>[0]>[0]) => {
  const key = (await run(catalog.recording.locateVolume(store))).coordinationKey;
  const volume = volumeAt(key, catalog.owner.appRoot);
  const provider = catalog.provider({
    locateVolume: volume.locateVolume,
    importVolume: <E, R>(spec: VolumeArchiveImportSpec<E, R>) =>
      Effect.gen(function* () {
        yield* Stream.runDrain(spec.archive);
        yield* spec.beforeCommit;
        const record = yield* Effect.orDie(readVolumePublication(catalog.stateStore, key));
        volume.state.operation = record?.operation ?? "unrecorded";
        volume.state.contents = "new";
        spec.onCommit?.();
      }),
  });
  return {
    state: volume.state,
    mover: catalog.mover(provider),
    recorded: async () => (await run(readVolumePublication(catalog.stateStore, key))) !== null,
  };
};

test("replaces the contents of the same volume and records it as an upgrade", async () => {
  await fixture(async ({ state, mover, recorded }) => {
    let commits = 0;
    await runScoped(
      mover.upgradeVolume(store, Stream.make(newData), {
        expectedGeneration: "generation-1",
        onCommit: () => {
          commits += 1;
        },
      }),
    );
    expect(state).toEqual({ generation: "generation-1", contents: "new", operation: "upgrade" });
    expect(commits).toBe(1);
    expect(await recorded()).toBe(false);
  });
});

test.each([
  ["the source fails after its last byte", { archive: "source-failed" }],
  ["the caller's last check refuses", { check: "refused" }],
] as const)("changes nothing when %s, and returns that failure as it was", async (_name, failure) => {
  await fixture(async ({ state, mover, recorded }) => {
    let committed = false;
    const archive =
      "archive" in failure
        ? Stream.concat(Stream.make(newData), Stream.fail(failure.archive))
        : Stream.make(newData);
    const error = await runScoped(
      mover
        .upgradeVolume(store, archive, {
          expectedGeneration: "generation-1",
          beforeCommit: "check" in failure ? Effect.fail(failure.check) : Effect.void,
          onCommit: () => {
            committed = true;
          },
        })
        .pipe(Effect.flip),
    );
    expect(error).toBe("archive" in failure ? failure.archive : failure.check);
    expect(state.contents).toBe("old");
    expect(committed).toBe(false);
    expect(await recorded()).toBe(false);
  });
});

test.each([
  ["before the copy", true],
  ["while the data was loading", false],
])("refuses a volume that was replaced %s", async (_name, early) => {
  await fixture(async ({ state, mover }) => {
    if (early) state.generation = "generation-2";
    const archive = Stream.make(newData).pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          state.generation = "generation-2";
        }),
      ),
    );
    const error = await runScoped(
      mover.upgradeVolume(store, archive, { expectedGeneration: "generation-1" }).pipe(Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "DataTransferError", operation: "upgradeVolume" });
    expect(state.contents).toBe("old");
  });
});
