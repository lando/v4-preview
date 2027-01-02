import { expect, test } from "bun:test";
import type { Redactor } from "@lando/sdk/secrets";
import { DateTime, Effect } from "effect";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { FakeEngine, fakeEngineIdentity } from "./support/fake-engine.ts";

const passthroughRedactor = {
  redactString: (value: string) => value,
  redactPrefix: (value: string) => ({ text: value, open: undefined }),
  redactValue: (value: unknown) => value,
} satisfies Redactor;

test("maps labeled and legacy snapshot images and restricts the image query", async () => {
  const requests: string[] = [];
  const engine = new FakeEngine();
  const labeled = `sha256:${"a".repeat(64)}`;
  const legacy = `sha256:${"b".repeat(64)}`;
  engine.onRequest = (request) => requests.push(request.path);
  for (const image of [
    {
      Id: labeled,
      Size: 42,
      Created: 100,
      RepoTags: ["localhost/lando-volume-snapshot:sanitized"],
      Labels: { "dev.lando.snapshot-id": "Original-ID" },
    },
    {
      Id: legacy,
      Size: 9,
      Created: 200,
      RepoTags: ["localhost/lando-volume-snapshot:old"],
      Labels: null,
    },
    { Id: `sha256:${"c".repeat(64)}`, Size: 1, Created: 300, RepoTags: ["unrelated:image"] },
  ])
    engine.assets.images.set(image.Id, image);
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: fakeEngineIdentity.endpoint,
    capabilities: { volumeSnapshot: "native" },
    redactor: passthroughRedactor,
    api: engine.api,
  });
  const images = await Effect.runPromise(plane.listVolumeSnapshots());
  expect(images.map((image) => ({ ...image, createdAt: DateTime.toEpochMillis(image.createdAt) }))).toEqual([
    {
      ref: {
        provider: "lando",
        engine: fakeEngineIdentity,
        id: "Original-ID",
        digest: labeled,
        sizeBytes: 42,
        format: "native",
      },
      createdAt: 100000,
      labels: { "dev.lando.snapshot-id": "Original-ID" },
    },
    {
      ref: {
        provider: "lando",
        engine: fakeEngineIdentity,
        id: "old",
        digest: legacy,
        sizeBytes: 9,
        format: "native",
      },
      createdAt: 200000,
      labels: {},
    },
  ]);
  const imageRequests = requests.filter((path) => path.startsWith("/images/"));
  expect(imageRequests).toHaveLength(1);
  expect(
    JSON.parse(new URL(`http://engine${imageRequests[0]}`).searchParams.get("filters") ?? "null"),
  ).toEqual({
    reference: ["localhost/lando-volume-snapshot:*"],
  });
});

test("returns no snapshot artifacts for a non-native provider without HTTP", async () => {
  const engine = new FakeEngine().inject(
    "image.list",
    Effect.die("Non-native listing must not access the runtime"),
  );
  const plane = makeProviderDataPlane({
    providerId: "docker",
    capabilities: { volumeSnapshot: "none" },
    redactor: passthroughRedactor,
    api: { ...engine.api, info: Effect.die("Non-native listing must not probe the engine") },
  });
  expect(await Effect.runPromise(plane.listVolumeSnapshots())).toEqual([]);
});

for (const startRuntime of [false, undefined]) {
  test.each(["before", "during"])(
    `snapshot ${startRuntime === false ? "GC" : "removal"} protects an image retagged %s deletion`,
    async (when) => {
      const engine = new FakeEngine();
      const digest = `sha256:${"a".repeat(64)}`;
      const tag = "localhost/lando-volume-snapshot:approved";
      const original = { Id: digest, Size: 7, RepoTags: [tag] };
      const replacement = { ...original, Id: `sha256:${"b".repeat(64)}` };
      engine.assets.images.set(digest, original);
      engine.assets.images.set(tag, when === "before" ? replacement : original);
      engine.observers.set("image.delete", () => engine.assets.images.set(tag, replacement));
      const plane = makeProviderDataPlane({
        providerId: "lando",
        capabilities: { volumeSnapshot: "native" },
        redactor: passthroughRedactor,
        api: engine.api,
      });
      const result = await Effect.runPromise(
        Effect.scoped(
          plane.removeVolumeSnapshot(
            {
              provider: "lando",
              id: "approved",
              digest,
              sizeBytes: 7,
              format: "native",
              engine: fakeEngineIdentity,
            },
            startRuntime === undefined ? undefined : { startRuntime },
          ),
        ).pipe(Effect.result),
      );
      expect(result._tag).toBe(when === "before" ? "Failure" : "Success");
      expect(engine.assets.images.get(tag)?.Id).toBe(`sha256:${"b".repeat(64)}`);
      expect(engine.assets.images.has(digest)).toBe(when === "before");
    },
  );
}
