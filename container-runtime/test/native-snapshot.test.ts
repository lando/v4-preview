import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor, taggedErrorJson } from "@lando/sdk/command-result";
import { AppId } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { dataHelperImage, makeProviderDataPlane } from "../src/data-plane.ts";
import { echoHelperPull } from "./helper-pull-support.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const tag = "localhost/lando-volume-snapshot:saved";
const original = { Id: `sha256:${"a".repeat(64)}`, Size: 4096, RepoTags: [tag] };
const replacement = { ...original, Id: `sha256:${"b".repeat(64)}` };
const snapshot = {
  provider: "lando",
  id: "saved",
  digest: original.Id,
  sizeBytes: original.Size,
  format: "native",
} as const;
const volume = { app: AppId.make("app"), store: "data" };
const restore = { snapshot, target: volume, expectedTargetGeneration: "gen-1" };
const capture = { volume, snapshotId: snapshot.id };
const planeFor = (engine: FakeEngine, pulled: string[] = []) =>
  makeProviderDataPlane({
    providerId: snapshot.provider,
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    pullHelperImage: echoHelperPull(pulled),
    api: engine.api,
  });

const restoreEngine = () => {
  const engine = new FakeEngine();
  engine.assets.volumes.set(volume.store, {
    Name: volume.store,
    Labels: { "dev.lando.volume-instance": restore.expectedTargetGeneration },
  });
  return engine;
};

test.each([false, true])(
  "restore uses the verified local image after a retag (overwrite: %s)",
  async (overwrite) => {
    const engine = restoreEngine();
    const pulled: string[] = [];
    engine.assets.images.set(original.Id, original);
    engine.assets.images.set(tag, original);
    engine.observers.set("container.create", () => engine.assets.images.set(tag, replacement));
    await Effect.runPromise(Effect.scoped(planeFor(engine, pulled).restoreVolume({ ...restore, overwrite })));
    expect(engine.containers.history[0]?.imageId).toBe(original.Id);
    expect(engine.containers.history[0]?.config.Image).toBe(original.Id.slice(7));
    expect(pulled).toEqual(overwrite ? [dataHelperImage.ref] : []);
    expect(engine.requests.filter(({ operation }) => operation === "image.pull")).toEqual([]);
  },
);

test("a local image that vanishes at container create cannot fall back to a replacement or registry", async () => {
  const engine = restoreEngine();
  const pulled: string[] = [];
  engine.assets.images.set(tag, original);
  engine.assets.images.set(`docker.io/library/${original.Id}`, replacement);
  engine.observers.set("container.create", () => engine.assets.images.set(tag, replacement));
  const result = await Effect.runPromise(
    Effect.scoped(planeFor(engine, pulled).restoreVolume(restore)).pipe(Effect.result),
  );
  expect(result._tag).toBe("Failure");
  expect(engine.containers.history.every(({ imageId }) => imageId !== replacement.Id)).toBe(true);
  expect(pulled).toEqual([dataHelperImage.ref]);
  expect(engine.requests.some(({ operation }) => operation === "image.pull")).toBe(false);
});

test.each(["removal", "rollback"])(
  "a vanished ID never deletes a similarly named local tag during %s",
  async (operation) => {
    const engine = new FakeEngine();
    engine.assets.images.set(tag, original);
    let unrelated: string | undefined;
    engine.observers.set("image.delete", () => {
      const saved = engine.assets.images.get(tag);
      if (!saved) throw new Error("Expected the saved image before deletion");
      unrelated = `docker.io/library/${saved.Id}`;
      engine.assets.images.delete(tag);
      engine.assets.images.set(unrelated, { ...replacement, RepoTags: [unrelated] });
    });
    const plane = planeFor(engine);
    if (operation === "rollback") engine.fail("image.inspect", { status: 500, body: "" });
    const action =
      operation === "rollback"
        ? plane.snapshotVolume(capture).pipe(Effect.asVoid)
        : plane.removeVolumeSnapshot(snapshot);
    const result = await Effect.runPromise(Effect.scoped(action).pipe(Effect.result));
    expect(result._tag).toBe("Failure");
    if (!unrelated) throw new Error("Deletion was not attempted");
    expect(engine.assets.images.get(unrelated)?.Id).toBe(replacement.Id);
  },
);

test.each([
  { reason: "retagged", image: replacement },
  { reason: "renamed", image: { ...original, RepoTags: ["other:tag"] } },
  { reason: "shared", image: { ...original, RepoTags: [tag, "other:tag"] } },
  { reason: "size mismatch", image: { ...original, Size: 1 } },
  { reason: "incomplete inspect", image: { Id: original.Id, Size: original.Size } },
  {
    reason: "different snapshot",
    image: { ...original, Config: { Labels: { "dev.lando.snapshot-id": "Saved" } } },
  },
  {
    reason: "different provider",
    image: { ...original, Config: { Labels: { "dev.lando.provider": "docker" } } },
  },
  {
    reason: "live volume owner",
    image: { ...original, Config: { Labels: { "dev.lando.volume-owner": "/volume/owner" } } },
  },
  { reason: "foreign reference", image: original, ref: { ...snapshot, provider: "other" } },
  { reason: "short ID", image: { ...original, Id: "abcdef" }, ref: { ...snapshot, digest: "abcdef" } },
  { reason: "invalid size", image: { ...original, Size: -1 }, ref: { ...snapshot, sizeBytes: -1 } },
])("refuses to restore or remove an unverified snapshot: $reason", async ({ image, ref = snapshot }) => {
  const engine = restoreEngine();
  engine.assets.images.set(tag, image);
  const plane = planeFor(engine);
  for (const op of [plane.restoreVolume({ ...restore, snapshot: ref }), plane.removeVolumeSnapshot(ref)]) {
    const result = await Effect.runPromise(Effect.scoped(op).pipe(Effect.result));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  }
  expect(engine.requests.every(({ method }) => method === "GET")).toBe(true);
});

test.each(["before", "during"])(
  "a missing tag %s removal is inconclusive while the image ID still exists",
  async (when) => {
    const engine = new FakeEngine();
    if (when === "during") {
      engine.assets.images.set(tag, original);
      engine.observers.set("image.delete", () => engine.assets.images.delete(tag));
      engine.fail("image.delete", { status: 404, body: "" });
    }
    engine.assets.images.set(original.Id, { ...original, RepoTags: [] });
    const result = await Effect.runPromise(
      Effect.scoped(planeFor(engine).removeVolumeSnapshot(snapshot)).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(engine.assets.images.has(original.Id)).toBe(true);
  },
);

test("a missing snapshot cannot be restored and repeated removal is a verified no-op", async () => {
  const engine = restoreEngine();
  const plane = planeFor(engine);
  engine.assets.images.set(tag, original);
  await Effect.runPromise(
    Effect.scoped(plane.removeVolumeSnapshot({ ...snapshot, digest: original.Id.slice(7) })),
  );
  expect(engine.assets.images.has(tag)).toBe(false);
  await Effect.runPromise(Effect.scoped(plane.removeVolumeSnapshot(snapshot)));
  expect(engine.requests.filter(({ operation }) => operation === "image.delete")).toHaveLength(1);
  const result = await Effect.runPromise(Effect.scoped(plane.restoreVolume(restore)).pipe(Effect.result));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  expect(engine.containers.history).toHaveLength(0);
});

test("capture refuses a different image tagged between commit and inspection and rolls back only its commit", async () => {
  const engine = new FakeEngine();
  let committedId: string | undefined;
  engine.observers.set("image.commit", () => {
    engine.observers.set("image.inspect", () => {
      engine.observers.delete("image.inspect");
      const committed = engine.assets.images.get(tag);
      if (!committed) throw new Error("Expected the daemon to commit");
      committedId = committed.Id;
      engine.assets.images.set(committed.Id, { ...committed, RepoTags: [] });
      engine.assets.images.set(tag, { ...committed, Id: replacement.Id });
    });
  });
  const result = await Effect.runPromise(
    Effect.scoped(planeFor(engine).snapshotVolume(capture)).pipe(Effect.result),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  expect(engine.assets.images.get(tag)?.Id).toBe(replacement.Id);
  if (!committedId) throw new Error("Commit was not observed");
  expect(engine.assets.image(committedId)).toBeUndefined();
});

test("a failed commit cannot delete an unrelated image now at its tag", async () => {
  const engine = new FakeEngine().fail("image.commit", {
    status: 500,
    body: JSON.stringify({ Id: replacement.Id }),
  });
  engine.observers.set("image.commit", () => engine.assets.images.set(tag, replacement));
  const result = await Effect.runPromise(
    Effect.scoped(planeFor(engine).snapshotVolume(capture)).pipe(Effect.result),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  expect(engine.assets.images.get(tag)).toEqual(replacement);
  expect(engine.requests.some(({ operation }) => operation === "image.delete")).toBe(false);
});

test.each([
  { status: 201, body: "not-json" },
  { status: 201, body: JSON.stringify({ id: tag }) },
  { status: 201, body: JSON.stringify({ Id: "sha256:short" }) },
  { status: 500, body: "commit response failed" },
])(
  "a remote commit with an unusable response is not catalogued and can be cleaned up ($body)",
  async (response) => {
    const engine = new FakeEngine().fail("image.commit", response);
    engine.observers.set("image.commit", (input) => {
      engine.assets.commit(input, new URL(input.path, "http://fake-engine"), engine.containers);
    });
    const result = await Effect.runPromise(
      Effect.scoped(planeFor(engine).snapshotVolume(capture)).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(engine.assets.images.has(tag)).toBe(false);
    expect(engine.requests.filter(({ operation }) => operation === "image.delete")).toHaveLength(1);
  },
);

test("capture checks the engine's actual labels instead of filling them in from the request", async () => {
  const engine = new FakeEngine();
  engine.observers.set("image.inspect", () => {
    const image = engine.assets.images.get(tag);
    if (!image?.Config) throw new Error("Expected committed labels");
    const { "dev.lando.snapshot-store": _lost, ...labels } = image.Config.Labels;
    engine.assets.images.set(tag, { ...image, Config: { Labels: labels } });
  });
  const result = await Effect.runPromise(
    Effect.scoped(
      planeFor(engine).snapshotVolume({
        ...capture,
        labels: { "dev.lando.snapshot-store": "store-key" },
      }),
    ).pipe(Effect.result),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  expect(engine.assets.images.has(tag)).toBe(false);
});

test("a failed helper release after commit still rolls back the receipt", async () => {
  const engine = new FakeEngine().fail("container.delete", { status: 500, body: "" });
  const result = await Effect.runPromiseExit(Effect.scoped(planeFor(engine).snapshotVolume(capture)));
  expect(Exit.isFailure(result)).toBe(true);
  expect(engine.requests.filter(({ operation }) => operation === "image.delete")).toHaveLength(1);
  expect(engine.assets.images.has(tag)).toBe(false);
});

test.each(["image.commit", "image.inspect", "image.list"] as const)(
  "invalid %s JSON is not retained in snapshot errors",
  async (operation) => {
    const secret = "snapshot-payload-canary";
    const engine = new FakeEngine().fail(operation, {
      status: operation === "image.commit" ? 201 : 200,
      body: JSON.stringify(
        operation === "image.list"
          ? [{ ...original, Id: secret, Created: 100, Labels: { secret } }]
          : { ...original, Id: secret, Config: { Labels: { secret } } },
      ),
    });
    const plane = planeFor(engine);
    const action =
      operation === "image.list"
        ? plane.listVolumeSnapshots().pipe(Effect.asVoid)
        : plane.snapshotVolume(capture).pipe(Effect.asVoid);
    const result = await Effect.runPromiseExit(Effect.scoped(action));
    if (!Exit.isFailure(result)) throw new Error("Expected a malformed image response to fail");
    const failure = failureOutcomeFromCause(result.cause);
    expect(failure.error).toMatchObject({ _tag: "VolumeOperationError" });
    expect(JSON.stringify(taggedErrorJson(failure.error))).not.toContain(secret);
    expect(JSON.stringify(failure)).not.toContain(secret);
  },
);
