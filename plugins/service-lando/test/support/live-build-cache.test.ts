import { expect, test } from "bun:test";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { Effect } from "effect";
import { retireLiveBuildImages } from "./live-build-cache.ts";

const fakeImages = (
  entries: Readonly<Record<string, { readonly children?: readonly string[]; readonly denied?: true }>>,
) => {
  const remaining = new Map(Object.entries(entries));
  const api: EngineHttpApi = {
    request: ({ method, path }) => {
      const url = new URL(path, "http://podman");
      if (method === "GET" && url.pathname === "/images/json") {
        return Effect.succeed({
          status: 200,
          body: JSON.stringify([...remaining.keys()].map((ref) => ({ Id: `sha256:${ref}` }))),
        });
      }
      if (method === "GET" && url.pathname === "/containers/json")
        return Effect.succeed({ status: 200, body: "[]" });
      if (method !== "DELETE" || !url.pathname.startsWith("/images/"))
        throw new TypeError(`Unexpected Podman request: ${method} ${path}`);

      const ref = url.pathname.slice("/images/".length);
      const image = remaining.get(ref);
      if (image === undefined) return Effect.succeed({ status: 404, body: "{}" });
      if (image.denied) return Effect.succeed({ status: 500, body: '{"message":"storage is read-only"}' });
      if (image.children?.some((child) => remaining.has(child)))
        return Effect.succeed({ status: 409, body: '{"message":"image has a dependent child"}' });
      remaining.delete(ref);
      return Effect.succeed({ status: 200, body: "[]" });
    },
  };
  return { api, remaining };
};

test("retires cached parents when Podman lists them before their children", async () => {
  const { api, remaining } = fakeImages({
    base: { children: ["intermediate"] },
    intermediate: { children: ["leaf"] },
    leaf: {},
  });

  await retireLiveBuildImages(api);

  expect([...remaining.keys()]).toEqual([]);
});

test("reports the actual removal error and parents that still cannot be removed", async () => {
  const { api, remaining } = fakeImages({
    base: { children: ["denied"] },
    denied: { denied: true },
    unrelatedLeaf: {},
  });

  const failure: unknown = await retireLiveBuildImages(api).catch((error: unknown) => error);

  if (!(failure instanceof AggregateError))
    throw new TypeError("Expected image failures", { cause: failure });
  const errors: readonly unknown[] = failure.errors;
  expect(errors).toHaveLength(2);
  const forRef = (ref: string) =>
    errors.find((error) => error instanceof Error && "ref" in error && error.ref === ref);
  expect(forRef("denied")).toHaveProperty("cause._tag", "ProviderInternalError");
  expect(forRef("denied")).toHaveProperty("message", expect.stringContaining("storage is read-only"));
  expect(forRef("base")).toHaveProperty("cause.kind", "in-use");
  expect([...remaining.keys()]).toEqual(["base", "denied"]);
});
