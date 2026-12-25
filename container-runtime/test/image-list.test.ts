import { expect, test } from "bun:test";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { BUILT_ARTIFACT_STORE_LABEL } from "../src/image-build.ts";
import { listContainerArtifacts, listImageSummaries, normalizeImageRef } from "../src/image-list.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const ctx = { providerId: "podman", remediation: "Start the runtime and retry.", env: {} };
const apiFor = (engine: FakeEngine) => ({
  request: (input: Parameters<FakeEngine["request"]>[0]) =>
    engine.request(input).pipe(
      mapFailures((error) =>
        error instanceof ProviderUnavailableError || error instanceof ProviderInternalError
          ? error
          : new ProviderInternalError({
              ...ctx,
              operation: "request",
              message: error.message,
              cause: error,
            }),
      ),
    ),
});
const list = (engine: FakeEngine, labels: Readonly<Record<string, string>> = {}) =>
  listContainerArtifacts(apiFor(engine), { labels }, ctx);

test.each([
  ["docker.io/library/lando-build-a:latest", "lando-build-a"],
  ["localhost/lando-build-a:latest", "lando-build-a"],
  ["example.test/team/image:v2", "example.test/team/image:v2"],
  ["docker.io/library/php:8.3", "php:8.3"],
])("normalizes runtime ref %s to requested tag %s", (ref, expected) => {
  expect(normalizeImageRef(ref)).toBe(expected);
});

test("listing matches every label and preserves runtime IDs and normalized names", async () => {
  const engine = new FakeEngine();
  engine.assets.images.set("built", {
    Id: "sha256:built",
    Size: 1,
    Config: { Labels: { store: "a", owner: "web" } },
    RepoTags: ["docker.io/library/built:latest", "localhost/alias:latest", "example/image:v2"],
  });
  engine.assets.images.set("leaf", {
    Id: "sha256:leaf",
    Size: 1,
    Config: { Labels: { store: "a", owner: "web" } },
    RepoTags: ["<none>:<none>"],
  });
  engine.assets.images.set("other", {
    Id: "sha256:other",
    Size: 1,
    Config: { Labels: { store: "a", owner: "other" } },
  });
  expect(await Effect.runPromise(list(engine, { store: "a", owner: "web" }))).toEqual([
    { id: "sha256:built", refs: ["built", "alias", "example/image:v2"] },
    { id: "sha256:leaf", refs: [] },
  ]);
  const url = new URL(engine.httpRequests[0]?.path ?? "", "http://fake-engine");
  expect(url.pathname).toBe("/images/json");
  expect(url.searchParams.has("all")).toBe(false);
  expect(JSON.parse(url.searchParams.get("filters") ?? "{}")).toEqual({ label: ["store=a", "owner=web"] });
});

test("dangling listing keeps the engine's Dangling verdict and requests dangling rows only", async () => {
  const engine = new FakeEngine();
  engine.fail("image.list", {
    status: 200,
    body: JSON.stringify([
      { Id: "sha256:leaf", ParentId: "sha256:parent", RepoTags: ["<none>:<none>"], Dangling: true },
      { Id: "sha256:parent", RepoTags: null },
      { Id: "sha256:member", RepoTags: [] },
    ]),
  });
  const rows = await Effect.runPromise(
    listImageSummaries(apiFor(engine), undefined, ctx, { dangling: true }),
  );
  expect(rows).toEqual([
    { Id: "sha256:leaf", ParentId: "sha256:parent", RepoTags: ["<none>:<none>"], Dangling: true },
    { Id: "sha256:parent", RepoTags: null },
    { Id: "sha256:member", RepoTags: [] },
  ]);
  const url = new URL(engine.httpRequests[0]?.path ?? "", "http://fake-engine");
  expect(url.pathname).toBe("/images/json");
  expect(url.searchParams.has("all")).toBe(false);
  expect(JSON.parse(url.searchParams.get("filters") ?? "{}")).toEqual({
    label: [],
    dangling: ["true"],
  });
});

test("an unknown label returns an empty listing", async () => {
  const engine = new FakeEngine();
  engine.assets.images.set("other", {
    Id: "sha256:other",
    Size: 1,
    Config: { Labels: { store: "a" } },
  });
  expect(await Effect.runPromise(list(engine, { unknown: "label" }))).toEqual([]);
});

test("listing handles null and absent runtime tags as unnamed images", async () => {
  const engine = new FakeEngine();
  engine.fail("image.list", { status: 200, body: '[{"Id":"raw-id","RepoTags":null},{"Id":"other-id"}]' });
  expect(await Effect.runPromise(list(engine))).toEqual([
    { id: "raw-id", refs: [] },
    { id: "other-id", refs: [] },
  ]);
});

test("listing an unreachable runtime reports ProviderUnavailableError", async () => {
  const engine = new FakeEngine();
  engine.fail(
    "image.list",
    new ProviderUnavailableError({ ...ctx, operation: "request", message: "offline" }),
  );
  expect(await Effect.runPromise(Effect.result(list(engine)))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderUnavailableError", operation: "listArtifacts" },
  });
});

test("listing errors redact runtime details", async () => {
  const engine = new FakeEngine();
  engine.fail("image.list", {
    status: 500,
    body: '{"message":"https://user:private-password@example.test failed"}',
  });
  const result = await Effect.runPromise(Effect.result(list(engine)));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ProviderInternalError",
      operation: "listArtifacts",
      message: expect.stringContaining("example.test failed"),
    },
  });
  expect(JSON.stringify(result)).not.toContain("private-password");
});

test.each(["not JSON", '[{"Id":7}]'])("malformed listing %s is an internal error", async (body) => {
  const engine = new FakeEngine();
  engine.fail("image.list", { status: 200, body });
  expect(await Effect.runPromise(Effect.result(list(engine)))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderInternalError", operation: "listArtifacts" },
  });
});

test("a Docker listing of a build store includes images holding a killed build's temporary name", async () => {
  const labeled = {
    Id: "sha256:authored",
    RepoTags: ["lando-build-abcd1234-docker-web-key:base-1"],
    Labels: { [BUILT_ARTIFACT_STORE_LABEL]: "abcd1234" },
  };
  const requests: unknown[] = [];
  const api = {
    request: ({ path }: { readonly path: string }) =>
      Effect.sync(() => {
        const filters = JSON.parse(new URL(path, "http://engine").searchParams.get("filters") ?? "{}");
        requests.push(filters);
        const rows = [
          labeled,
          { Id: "sha256:pulled", RepoTags: ["alpine:3.20", "lando-build-abcd1234-docker-web-key:base-2"] },
          { Id: "sha256:other-store", RepoTags: ["lando-build-ffff0000-docker-web-key:base-3"] },
        ];
        return { status: 200, body: JSON.stringify("reference" in filters ? rows : [labeled]) };
      }),
  };
  const listing = await Effect.runPromise(
    listContainerArtifacts(api, { labels: { [BUILT_ARTIFACT_STORE_LABEL]: "abcd1234" } }, ctx, {
      buildBaseNames: true,
    }),
  );

  expect(requests).toEqual([
    { label: [`${BUILT_ARTIFACT_STORE_LABEL}=abcd1234`] },
    { label: [], reference: ["lando-build-abcd1234-*:base-*"] },
  ]);
  expect(listing).toEqual([
    { id: "sha256:authored", refs: ["lando-build-abcd1234-docker-web-key:base-1"] },
    { id: "sha256:pulled", refs: ["lando-build-abcd1234-docker-web-key:base-2"] },
  ]);
});
