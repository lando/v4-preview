import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { AppId, ProviderId } from "@lando/sdk/schema";
import { Effect, Exit, Stream } from "effect";
import { dataHelperImage, makeProviderDataPlane } from "../src/data-plane.ts";
import { DATA_HELPER_ROLE, PROVIDER_LABEL, ROLE_LABEL } from "../src/labels.ts";
import { encodeUstarHeader, endOfArchive } from "../src/tar.ts";
import { VOLUME_ARCHIVE_SWAP_HELD_EXIT } from "../src/volume-archive.ts";
import { FakeEngine, fakeEngineIdentity } from "./support/fake-engine.ts";

const volume = { app: AppId.make("app"), store: "data" };
const archive = Buffer.concat([
  encodeUstarHeader({ typeflag: "0", size: 0, name: "./file", mode: 0o600 }),
  endOfArchive(),
]);
const container = (name: string, State: string, Labels = {}) => ({
  Id: `${name}-id`,
  Names: [`/${name}`],
  State,
  Labels,
  Mounts: [{ Type: "volume", Name: volume.store }],
});
const helper = container("lando-helper", "running", {
  [ROLE_LABEL]: DATA_HELPER_ROLE,
  [PROVIDER_LABEL]: "lando",
});

const run = async (
  operation: (typeof operations)[number],
  list: { readonly status: number; readonly body: string },
  exitCode: number,
) => {
  const engine = new FakeEngine({ stdout: archive, exitCode }).inject("container.list", Effect.succeed(list));
  const tag = "localhost/lando-volume-snapshot:saved";
  const image = { Id: `sha256:${"a".repeat(64)}`, Size: 1, RepoTags: [tag] };
  engine.assets.images.set(tag, image);
  engine.assets.volumes.set(volume.store, {
    Name: volume.store,
    Labels: { "dev.lando.volume-instance": "gen-1" },
  });
  const plane = makeProviderDataPlane({
    providerId: "lando",
    api: engine.api,
    capabilities: { volumeSnapshot: "native", volumeArchive: true, volumeSubpath: true },
    redactor: identityRedactor,
    pullHelperImage: (ref) => Effect.succeed({ ref, digest: dataHelperImage.digest }),
  });
  const runs = {
    exportVolume: () => Stream.runDrain(plane.exportVolume(volume)),
    importVolume: () =>
      plane.importVolume({ target: volume, archive: Stream.make(archive), beforeCommit: Effect.void }),
    "importVolume with a fill": () =>
      plane.importVolume({ target: volume, fill: () => Effect.void, beforeCommit: Effect.void }),
    snapshotVolume: () => Effect.asVoid(plane.snapshotVolume({ volume })),
    restoreVolume: () =>
      plane.restoreVolume({
        target: volume,
        expectedTargetGeneration: "gen-1",
        snapshot: {
          provider: ProviderId.make("lando"),
          engine: fakeEngineIdentity,
          id: "saved",
          format: "native",
          digest: image.Id,
          sizeBytes: image.Size,
        },
      }),
  };
  const exit = await Effect.runPromiseExit(Effect.scoped(runs[operation]()));
  return {
    error: Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause).error : undefined,
    volumeLists: engine.requests.filter(
      ({ operation: name, path }) =>
        name === "container.list" && decodeURIComponent(path).includes('"volume":["data"]'),
    ).length,
    guarded: engine.containers.history.some(({ config }) =>
      JSON.stringify(config).includes(`exit ${VOLUME_ARCHIVE_SWAP_HELD_EXIT}`),
    ),
  };
};
const listed = (...containers: unknown[]) => ({ status: 200, body: JSON.stringify(containers) });

const operations = [
  "exportVolume",
  "importVolume",
  "importVolume with a fill",
  "snapshotVolume",
  "restoreVolume",
] as const;

test.each(operations)("%s names who keeps it from finishing an earlier restore", async (operation) => {
  const users = listed(
    container("web", "running"),
    container("jobs", "paused"),
    container("old", "exited"),
    helper,
  );
  const { error, volumeLists } = await run(operation, users, VOLUME_ARCHIVE_SWAP_HELD_EXIT);
  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    operation: operation.replace(" with a fill", ""),
    store: "data",
    message:
      "An earlier restore, import, or upgrade of volume data was cut short, and jobs and web are using the volume.",
    remediation: "Stop jobs and web, then retry.",
  });
  expect(volumeLists).toBe(1);
});

test("a volume in use with nothing unfinished exports as usual", async () => {
  const result = await run("exportVolume", listed(container("web", "running")), 0);
  expect(result).toEqual({ error: undefined, volumeLists: 1, guarded: true });
});

test.each([
  ["stopped containers and Lando's helper", listed(container("old", "exited"), helper), false],
  ["a listing that failed", { status: 500, body: "" }, true],
])("%s decide whether a swap may be finished", async (_case, list, guarded) => {
  const result = await run("exportVolume", list, 0);
  expect(result).toEqual({ error: undefined, volumeLists: 1, guarded });
});
