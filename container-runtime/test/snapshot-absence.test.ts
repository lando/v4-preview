import { expect, test } from "bun:test";
import { identityRedactor } from "@lando/sdk/command-result";
import { Effect } from "effect";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { FakeEngine, fakeEngineIdentity } from "./support/fake-engine.ts";

const tag = "localhost/lando-volume-snapshot:saved";
const original = { Id: `sha256:${"a".repeat(64)}`, Size: 4096, RepoTags: [tag] };
const snapshot = {
  provider: "lando",
  engine: fakeEngineIdentity,
  id: "saved",
  digest: original.Id,
  sizeBytes: original.Size,
  format: "native",
} as const;
const planeFor = (engine: FakeEngine) =>
  makeProviderDataPlane({
    providerId: snapshot.provider,
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    api: engine.api,
  });

const missing = { status: 404, body: "" };

test.each(["a", "b"])("null Names and RepoTags still identify untagged image %s", async (prefix) => {
  const engine = new FakeEngine().fail("image.list", {
    status: 200,
    body: JSON.stringify([{ Id: prefix.repeat(64), Names: null, RepoTags: null }]),
  });
  const result = await Effect.runPromise(
    Effect.scoped(planeFor(engine).removeVolumeSnapshot(snapshot)).pipe(Effect.result),
  );
  expect(result._tag).toBe(prefix === "a" ? "Failure" : "Success");
});

test.each(["surviving tag", "surviving ID", "inventory failure", "hidden ID"])(
  "a DELETE 500 must not hide uncertain absence: %s",
  async (scenario) => {
    const engine = new FakeEngine().fail("image.delete", { status: 500, body: "engine failed" });
    engine.assets.images.set(tag, original);
    engine.observers.set("image.delete", () => {
      if (scenario !== "surviving tag") engine.assets.images.delete(tag);
      if (scenario === "surviving ID" || scenario === "hidden ID")
        engine.assets.images.set(original.Id, { ...original, RepoTags: [] });
      if (scenario === "hidden ID") engine.fail("image.inspect", missing).fail("image.inspect", missing);
      if (scenario === "inventory failure") engine.fail("image.list", { status: 500, body: "" });
    });
    const result = await Effect.runPromise(
      Effect.scoped(planeFor(engine).removeVolumeSnapshot(snapshot)).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  },
);

const disappeared = (when: string) => {
  const engine = new FakeEngine();
  if (when === "during") {
    engine.assets.images.set(tag, original);
    engine.observers.set("image.delete", () => {
      engine.assets.images.delete(tag);
      engine.fail("image.inspect", missing).fail("image.inspect", missing);
    });
    engine.fail("image.delete", missing);
  } else engine.fail("image.inspect", missing).fail("image.inspect", missing);
  return engine;
};

test.each(["before", "during"])(
  "a missing tag %s removal is inconclusive while the image ID still exists",
  async (when) => {
    const engine = new FakeEngine();
    if (when === "during") {
      engine.assets.images.set(tag, original);
      engine.observers.set("image.delete", () => engine.assets.images.delete(tag));
      engine.fail("image.delete", missing);
    }
    engine.assets.images.set(original.Id, { ...original, RepoTags: [] });
    const result = await Effect.runPromise(
      Effect.scoped(planeFor(engine).removeVolumeSnapshot(snapshot)).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(engine.assets.images.has(original.Id)).toBe(true);
  },
);

for (const when of ["before", "during"]) {
  test.each([
    { reason: "renamed", row: { Id: original.Id, RepoTags: ["other:tag"] } },
    { reason: "untagged", row: { Id: original.Id.slice(7), RepoTags: null } },
    { reason: "tag reused", row: { Id: "b".repeat(64), RepoTags: [tag] } },
    { reason: "contradictory names", row: { Id: "b".repeat(64), RepoTags: [], Names: [tag] } },
    { reason: "invalid ID", row: { Id: "short", RepoTags: [] } },
    { reason: "unknown tags", row: { Id: "b".repeat(64) } },
  ])(`two 404s ${when} removal cannot override the full inventory: $reason`, async ({ row }) => {
    const engine = disappeared(when);
    engine.fail("image.list", { status: 200, body: JSON.stringify([row]) });
    const result = await Effect.runPromise(
      Effect.scoped(planeFor(engine).removeVolumeSnapshot(snapshot)).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  });

  test.each([404, 500, 200])(
    `an unreadable inventory (HTTP %d) ${when} GC is not proof of absence`,
    async (status) => {
      const engine = disappeared(when);
      engine.fail("image.list", { status, body: "not-json" });
      const result = await Effect.runPromise(
        Effect.scoped(planeFor(engine).removeVolumeSnapshot(snapshot, { startRuntime: false })).pipe(
          Effect.result,
        ),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    },
  );
}
