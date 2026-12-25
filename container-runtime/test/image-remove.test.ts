import { expect, test } from "bun:test";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { BUILT_ARTIFACT_STORE_LABEL } from "../src/image-build.ts";
import { removeContainerArtifact } from "../src/image-remove.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const ctx = { providerId: "podman", remediation: "Start the container runtime and retry.", env: {} };
const ref = "lando-build-0123abcd-podman-web-0123456789abcdef01234567";
const base = `${ref}-base`;
const remove = (engine: FakeEngine, target = ref, pruneParents?: boolean) =>
  removeContainerArtifact(
    {
      request: (input) =>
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
    },
    {
      providerId: ProviderId.make(ctx.providerId),
      ref: target,
      ...(pruneParents === undefined ? {} : { pruneParents }),
    },
    ctx,
  );

test("removing an unknown artifact is absent and idempotent", async () => {
  const engine = new FakeEngine();
  expect(await Effect.runPromise(remove(engine))).toEqual({ kind: "absent" });
  expect(await Effect.runPromise(remove(engine))).toEqual({ kind: "absent" });
});

test("removes only the requested ref even when a similarly named image exists", async () => {
  const engine = new FakeEngine();
  engine.assets.images.set("example/app", { Id: "app", Size: 1 });
  engine.assets.images.set("example/app-base", { Id: "app-base", Size: 1 });
  expect(await Effect.runPromise(remove(engine, "example/app"))).toEqual({ kind: "removed" });
  expect(engine.assets.images.has("example/app-base")).toBe(true);
});

test("an in-use image leaves similarly named images untouched", async () => {
  const engine = new FakeEngine();
  engine.assets.images.set(base, { Id: "base", Size: 1 });
  engine.fail("image.delete", { status: 409, body: '{"message":"image is used by container web"}' });
  expect(await Effect.runPromise(remove(engine))).toEqual({
    kind: "in-use",
    containers: [],
    reason: "image is used by container web",
  });
  expect(engine.assets.images.has(base)).toBe(true);
  expect(engine.requests).toHaveLength(2);
});

test.each([true, false])(
  "removes exactly the requested image when its presence is %s",
  async (finalPresent) => {
    const engine = new FakeEngine();
    if (finalPresent) engine.assets.images.set(ref, { Id: "final", Size: 1 });
    engine.assets.images.set(base, { Id: "base", Size: 1 });
    expect(await Effect.runPromise(remove(engine))).toEqual({ kind: finalPresent ? "removed" : "absent" });
    expect(engine.assets.images.has(ref)).toBe(false);
    expect(engine.assets.images.has(base)).toBe(true);
    expect(engine.httpRequests.map((request) => request.path)).toEqual([
      `/images/${encodeURIComponent(ref)}?noprune=true`,
    ]);
  },
);

test("a conflict on an unrelated image does not affect removal", async () => {
  const engine = new FakeEngine();
  engine.assets.images.set(ref, { Id: "final", Size: 1 });
  engine.assets.images.set(base, { Id: "base", Size: 1 });
  engine.onRequest = (request) => {
    if (new URL(request.path, "http://fake-engine").pathname === `/images/${encodeURIComponent(base)}`)
      engine.fail("image.delete", { status: 409, body: '{"message":"base is in use"}' });
  };
  expect(await Effect.runPromise(remove(engine))).toEqual({ kind: "removed" });
  expect(engine.assets.images.has(ref)).toBe(false);
  expect(engine.assets.images.has(base)).toBe(true);
});

test("transport failures identify the removal operation", async () => {
  const engine = new FakeEngine();
  engine.fail(
    "image.delete",
    new ProviderUnavailableError({ ...ctx, operation: "request", message: "offline" }),
  );
  const result = await Effect.runPromise(Effect.result(remove(engine)));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderUnavailableError", operation: "removeArtifact" },
  });
});

test("unexpected engine statuses fail with an internal removal error", async () => {
  const engine = new FakeEngine();
  engine.fail("image.delete", { status: 500, body: '{"message":"storage failure"}' });
  const result = await Effect.runPromise(Effect.result(remove(engine)));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderInternalError", operation: "removeArtifact" },
  });
});

test.each([undefined, false, true])(
  "parent pruning is explicit when pruneParents is %s",
  async (pruneParents) => {
    const engine = new FakeEngine();
    await Effect.runPromise(remove(engine, "example/app", pruneParents));
    const url = new URL(engine.httpRequests[0]?.path ?? "", "http://fake-engine");
    expect(url.searchParams.get("noprune")).toBe(pruneParents ? null : "true");
    expect(url.searchParams.has("force")).toBe(false);
  },
);

test.each(["example/app", "sha256:abcdef"])("in-use %s reports only its container names", async (target) => {
  const engine = new FakeEngine();
  engine.seedContainer("using-web", { Image: target.replace(/^sha256:/u, "") });
  engine.seedContainer("unrelated", { Image: "another/image" });
  engine.fail("image.delete", { status: 409, body: '{"message":"image is in use"}' });
  expect(await Effect.runPromise(remove(engine, target))).toEqual({
    kind: "in-use",
    containers: ["using-web"],
    reason: "image is in use",
  });
  const url = new URL(engine.httpRequests[1]?.path ?? "", "http://fake-engine");
  expect(url.searchParams.get("all")).toBe("true");
  expect(JSON.parse(url.searchParams.get("filters") ?? "{}")).toEqual({
    ancestor: [target.replace(/^sha256:/u, "")],
  });
});

test("in-use explanations are redacted", async () => {
  const engine = new FakeEngine();
  engine.fail("image.delete", {
    status: 409,
    body: '{"message":"https://user:private-password@example.test is in use"}',
  });
  const result = await Effect.runPromise(remove(engine));
  expect(result).toMatchObject({
    kind: "in-use",
    reason: expect.stringContaining("example.test is in use"),
  });
  expect(JSON.stringify(result)).not.toContain("private-password");
});

test("container lookup errors fail rather than reporting incomplete in-use evidence", async () => {
  const engine = new FakeEngine();
  engine.fail("image.delete", { status: 409, body: '{"message":"in use"}' });
  engine.fail("container.list", { status: 500, body: '{"message":"lookup failed"}' });
  expect(await Effect.runPromise(Effect.result(remove(engine)))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderInternalError", operation: "removeArtifact" },
  });
});

/** A Docker engine holding one image whose last name is a build's temporary base name. */
const temporaryBase = (inspection: { readonly status: number; readonly body: string }) => {
  const temporary = `${ref}:base-1`;
  const names = new Map([[temporary, "sha256:base"]]);
  const images = new Set(["sha256:base"]);
  const removal = removeContainerArtifact(
    {
      request: ({ method, path }) =>
        Effect.sync(() => {
          const url = new URL(path, "http://engine");
          if (url.pathname === "/images/create") {
            images.add("sha256:empty");
            names.set(`${url.searchParams.get("repo")}:${url.searchParams.get("tag")}`, "sha256:empty");
            return { status: 200, body: "" };
          }
          if (method === "GET") return inspection;
          // An engine deletes an image with its last name.
          images.delete(names.get(temporary) ?? "");
          names.delete(temporary);
          return { status: 200, body: "[]" };
        }),
    },
    { providerId: ProviderId.make("docker"), ref: temporary, pruneParents: false },
    ctx,
  );
  return { removal, names, images };
};
const inspected = (config: unknown) => ({ status: 200, body: JSON.stringify({ Config: config }) });
const store = (key: string) => inspected({ Labels: { [BUILT_ARTIFACT_STORE_LABEL]: key } });

test.each([
  ["a pulled image outlives it", inspected({ Labels: null }), true],
  [
    "an image that only mentions the label outlives it",
    inspected({ Cmd: [BUILT_ARTIFACT_STORE_LABEL] }),
    true,
  ],
  ["an image made from another store's artifact outlives it", store("ffff0000"), true],
  ["an image this store built goes with it", store("0123abcd"), false],
])("removing a build's temporary base name: %s", async (_, inspection, survives) => {
  const { removal, names, images } = temporaryBase(inspection);

  expect(await Effect.runPromise(removal)).toEqual({ kind: "removed" });
  expect([...names]).toEqual([]);
  expect([...images]).toEqual(survives ? ["sha256:base"] : []);
});

test.each([
  ["fails", { status: 500, body: '{"message":"database is locked"}' }],
  ["does not decode", { status: 200, body: "not JSON" }],
])("an inspection that %s removes nothing and fails the removal", async (_, inspection) => {
  const { removal, names, images } = temporaryBase(inspection);

  expect(await Effect.runPromise(Effect.result(removal))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderInternalError", operation: "removeArtifact" },
  });
  expect(names.size).toBe(1);
  expect([...images]).toEqual(["sha256:base"]);
});

test("a temporary base name that is already gone is absent", async () => {
  const { removal } = temporaryBase({ status: 404, body: '{"message":"No such image"}' });

  expect(await Effect.runPromise(removal)).toEqual({ kind: "absent" });
});

test.each(["acme/app:base-2", "lando-build-tools:base-2", "acme/lando-build-0123abcd-web:base-2"])(
  "removing %s, which no build named, sends only the removal",
  async (name) => {
    const requests: string[] = [];
    await Effect.runPromise(
      removeContainerArtifact(
        {
          request: ({ method }) => {
            requests.push(method);
            return Effect.succeed({ status: 200, body: "[]" });
          },
        },
        { providerId: ProviderId.make("docker"), ref: name },
        ctx,
      ),
    );
    expect(requests).toEqual(["DELETE"]);
  },
);
