import { expect, test } from "bun:test";
import type { AbsolutePath } from "@lando/sdk/schema";
import {
  type RuntimeProviderShape,
  type VolumeFill,
  type VolumeImportSpec,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Schema } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";

/** Writes the new data into the directories the provider hands out, by subpath. */
const written =
  (staging: Map<string, string>): VolumeFill<never, never> =>
  ({ subpath }) =>
    Effect.sync(() => {
      staging.set(subpath, "new");
    });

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
  const staging = new Map<string, string>();
  const provider = catalog.provider({
    locateVolume: volume.locateVolume,
    importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
      Effect.gen(function* () {
        if (spec.fill === undefined) throw new Error("fixture requires a fill");
        yield* spec.fill({ type: "volume", store: spec.target.store, subpath: "staging", readOnly: false });
        yield* spec.beforeCommit;
        const record = yield* Effect.orDie(readVolumePublication(catalog.stateStore, key));
        volume.state.operation = record?.operation ?? "unrecorded";
        volume.state.contents = staging.get("staging") ?? "empty";
        spec.onCommit?.();
      }),
  });
  return {
    state: volume.state,
    fill: written(staging),
    mover: catalog.mover(provider),
    /** Something Lando can't read sits where the publication record goes. */
    breakRecord: Effect.gen(function* () {
      const bucket = yield* catalog.stateStore.open({
        root: "userData",
        namespace: "volume-publication",
        key: `${physicalVolumeLockKey(key)}.json`,
        schema: Schema.String,
        version: 1,
        onCorrupt: "fail",
      });
      yield* bucket.set("not a record");
    }).pipe(Effect.orDie),
    recorded: async () => (await run(readVolumePublication(catalog.stateStore, key))) !== null,
  };
};

test("replaces the contents of the same volume and records it as an upgrade", async () => {
  await fixture(async ({ state, fill, mover, recorded }) => {
    let commits = 0;
    await runScoped(
      mover.upgradeVolume(store, fill, {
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
  ["the fill fails after it wrote everything", { fill: "fill-failed" }],
  ["the caller's last check refuses", { check: "refused" }],
] as const)("changes nothing when %s, and returns that failure as it was", async (_name, failure) => {
  await fixture(async ({ state, fill, mover, recorded }) => {
    let committed = false;
    const upgrade: VolumeFill<string, never> = (staging) =>
      fill(staging).pipe(Effect.andThen("fill" in failure ? Effect.fail(failure.fill) : Effect.void));
    const error = await runScoped(
      mover
        .upgradeVolume(store, upgrade, {
          expectedGeneration: "generation-1",
          beforeCommit: "check" in failure ? Effect.fail(failure.check) : Effect.void,
          onCommit: () => {
            committed = true;
          },
        })
        .pipe(Effect.flip),
    );
    expect(error).toBe("fill" in failure ? failure.fill : failure.check);
    expect(state.contents).toBe("old");
    expect(committed).toBe(false);
    expect(await recorded()).toBe(false);
  });
});

test("says that the contents may change only once the replacement is recorded", async () => {
  await fixture(async ({ state, fill, mover, breakRecord }) => {
    const seen: string[] = [];
    const upgrade = (broken: boolean) =>
      mover.upgradeVolume(store, fill, {
        expectedGeneration: "generation-1",
        beforeCommit: Effect.suspend(() => {
          seen.push("check");
          return broken ? breakRecord : Effect.void;
        }),
        onCommitting: Effect.sync(() => {
          seen.push(`committing ${state.contents}`);
        }),
        onCommit: () => {
          seen.push(`committed ${state.contents}`);
        },
      });
    await runScoped(upgrade(false));
    expect(seen).toEqual(["check", "committing old", "committed new"]);

    seen.length = 0;
    const error = await runScoped(upgrade(true).pipe(Effect.flip));
    expect(error).toMatchObject({ _tag: "DataTransferError", operation: "record-publication" });
    expect(seen).toEqual(["check"]);
  });
});

test.each([
  ["before the copy", true],
  ["while the data was loading", false],
])("refuses a volume that was replaced %s", async (_name, early) => {
  await fixture(async ({ state, fill, mover }) => {
    if (early) state.generation = "generation-2";
    const upgrade: VolumeFill<never, never> = (staging) =>
      fill(staging).pipe(
        Effect.andThen(
          Effect.sync(() => {
            state.generation = "generation-2";
          }),
        ),
      );
    const error = await runScoped(
      mover.upgradeVolume(store, upgrade, { expectedGeneration: "generation-1" }).pipe(Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "DataTransferError", operation: "upgradeVolume" });
    expect(state.contents).toBe("old");
  });
});
