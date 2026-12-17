import { expect, test } from "bun:test";
import { Effect } from "effect";
import { preflightDataRootPurge } from "../src/data-root-purge.ts";
import { purgeImages } from "./fixtures/purge-images.ts";

const options = {
  endpoint: "/fake/engine.sock",
  dataRoot: "/installation/a",
  buildStore: "abcd1234",
  pluginId: "@lando/provider-docker",
};
const ctx = { providerId: "docker", remediation: "Start the engine and retry.", env: {} };
const parent = { id: "sha256:parent", tags: [], store: options.buildStore };
const childTag = "localhost/lando-build-abcd1234-child:latest";
const child = { id: "sha256:child", tags: [childTag], store: options.buildStore, parent: parent.id };
const peer = { id: "sha256:peer", tags: ["my-project:latest"], store: "other-store", parent: parent.id };

const prepare = async (initial: Parameters<typeof purgeImages>[0]) => {
  const engine = purgeImages(initial);
  const preflight = await Effect.runPromise(
    preflightDataRootPurge(
      {
        request: ({ method, path }) =>
          Effect.sync(() => {
            const url = new URL(path, "http://fixture.invalid");
            const [, kind, ref] = url.pathname.split("/");
            const filters: { readonly label?: readonly string[] } = JSON.parse(
              url.searchParams.get("filters") ?? "{}",
            );
            if (kind === "images") {
              return engine.request(
                method,
                decodeURIComponent(ref ?? ""),
                url.searchParams,
                filters.label ?? [],
              );
            }
            return { status: 200, body: kind === "volumes" ? '{"Volumes":[]}' : "[]" };
          }),
      },
      ctx,
      options,
    ),
  );
  if (preflight.kind !== "reachable") throw new Error(`Fixture unexpectedly skipped: ${preflight.reason}`);
  return { engine, preflight };
};

test.each([false, true])("counts and removes an owned image chain (hidden edge: %s)", async (hidden) => {
  const { engine, preflight } = await prepare([parent, hidden ? { ...child, hideParent: true } : child]);

  expect(preflight.counts.image).toBe(2);
  expect([...engine.images.keys()]).toEqual([parent.id, child.id]);
  expect(await Effect.runPromise(preflight.sweep())).toMatchObject({
    removed: [`image ${childTag}`, `image ${parent.id}`],
    retained: [],
    failed: [],
  });
  expect([...engine.images.keys()]).toEqual([]);
});

test.each([false, true])(
  "retains an owned parent shared by a foreign child (hidden edge: %s)",
  async (hidden) => {
    const { engine, preflight } = await prepare([
      parent,
      child,
      hidden ? { ...peer, hideParent: true } : peer,
    ]);

    const result = await Effect.runPromise(preflight.sweep());
    expect(result.removed).toEqual([`image ${childTag}`]);
    expect(result.failed).toEqual([]);
    expect(result.retained).toEqual([expect.stringContaining(`image ${parent.id}:`)]);
    expect([...engine.images.keys()]).toEqual([parent.id, peer.id]);
  },
);

test("never prunes a base from another build store or removes one whose inspected store changed", async () => {
  const foreignBase = { ...parent, store: peer.store };
  const changed = { ...parent, id: "sha256:changed", store: peer.store, listedStore: options.buildStore };
  const { engine, preflight } = await prepare([foreignBase, child, changed]);

  const result = await Effect.runPromise(preflight.sweep());
  expect(result.removed).toEqual([`image ${childTag}`]);
  expect(result.failed).toEqual([]);
  expect(result.retained).toEqual([expect.stringContaining(`image ${changed.id}:`)]);
  expect([...engine.images.keys()]).toEqual([foreignBase.id, changed.id]);
});
