import { expect } from "bun:test";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { landoCacheStoreName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

const CacheVolume = Schema.fromJsonString(
  Schema.Struct({
    Name: Schema.NonEmptyString,
    Labels: Schema.Struct({
      "dev.lando.scope": Schema.Literal("global"),
      "dev.lando.storage-kind": Schema.Literal("cache"),
      "dev.lando.store": Schema.NonEmptyString,
      "dev.lando.volume-instance": Schema.NonEmptyString,
    }),
  }),
);

export async function allocateIdentityCache(request: NonNullable<EngineHttpApi["request"]>) {
  const key = `ldr-identity-${crypto.randomUUID()}`;
  const name = landoCacheStoreName(key);
  const path: `/${string}` = `/volumes/${encodeURIComponent(name)}`;
  const inspect = request({ method: "GET", path }).pipe(Effect.timeout("30 seconds"));
  const initial = await Effect.runPromise(inspect);
  expect(initial.status, `Refusing to claim cache ${name}: ${initial.body}`).toBe(404);

  const decode = (body: string) => {
    const volume = Schema.decodeUnknownSync(CacheVolume)(body);
    expect(volume.Name).toBe(name);
    expect(volume.Labels["dev.lando.store"]).toBe(name);
    return { name: volume.Name, instance: volume.Labels["dev.lando.volume-instance"] };
  };
  return {
    key,
    name,
    identity: Effect.gen(function* () {
      const response = yield* inspect;
      expect(response.status, `Inspect ${name}: ${response.body}`).toBe(200);
      return decode(response.body);
    }),
    async [Symbol.asyncDispose]() {
      await Effect.runPromise(
        Effect.gen(function* () {
          const response = yield* inspect;
          if (response.status === 404) return;
          expect(response.status, `Inspect ${name} for cleanup: ${response.body}`).toBe(200);
          decode(response.body);
          // The fixture proved this random name was unused. Do not force removal of any holder.
          const removed = yield* request({ method: "DELETE", path }).pipe(Effect.timeout("30 seconds"));
          expect([204, 404], `Remove ${name}: ${removed.body}`).toContain(removed.status);
        }),
      );
    },
  };
}
