import { mapFailures } from "@lando/sdk/command-result";
import { CacheError } from "@lando/sdk/errors";
import { CacheService } from "@lando/sdk/services";
import { Clock, type Context, Effect, Layer, Ref, Schema } from "effect";

import { AppPlanCacheWriter } from "./app-plan-writer.ts";
import { writeAtomicCacheFile } from "./atomic.ts";

interface CacheEntry {
  readonly value: unknown;
  readonly expiresAtMs?: number;
}

const expired = (entry: CacheEntry, nowMs: number): boolean =>
  entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs;

const removeKey = (entries: ReadonlyMap<string, CacheEntry>, key: string): Map<string, CacheEntry> => {
  const next = new Map(entries);
  next.delete(key);
  return next;
};

const decodeStored = <A, I>(key: string, value: unknown, schema?: Schema.Codec<A, I>) => {
  if (schema === undefined) {
    return Effect.succeed(value as A);
  }

  return Schema.decodeUnknownEffect(schema)(value).pipe(
    mapFailures(
      (decodeError) =>
        new CacheError({
          message: `Cached value for ${key} failed schema decode.`,
          key,
          decodeError,
          remediation:
            "Clear the affected Lando cache entry under the user cache root, then re-run the command.",
        }),
    ),
  );
};

const makeCacheService = (
  entries: Ref.Ref<ReadonlyMap<string, CacheEntry>>,
): Context.Service.Shape<typeof CacheService> =>
  CacheService.of({
    read: Effect.fn("CacheService.read")(function* <A, I>(key: string, schema?: Schema.Codec<A, I>) {
      const nowMs = yield* Clock.currentTimeMillis;
      const entry = (yield* Ref.get(entries)).get(key);

      if (entry === undefined) {
        return null;
      }

      if (expired(entry, nowMs)) {
        yield* Ref.update(entries, (current) => removeKey(current, key));
        return null;
      }

      return yield* decodeStored(key, entry.value, schema);
    }),
    write: Effect.fn("CacheService.write")(function* (key, value, ttlMs) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Ref.update(entries, (current) =>
        new Map(current).set(key, {
          value,
          ...(ttlMs === undefined ? {} : { expiresAtMs: nowMs + ttlMs }),
        }),
      );
    }),
    writeAtomic: (path, content) => writeAtomicCacheFile(path, content),
    invalidate: (key) => Ref.update(entries, (current) => removeKey(current, key)),
  });

export const layer: Layer.Layer<CacheService> = Layer.effect(
  CacheService,
  Ref.make<ReadonlyMap<string, CacheEntry>>(new Map()).pipe(Effect.map(makeCacheService)),
);

export { AppPlanCacheDrainBudget } from "./app-plan-writer.ts";
export { AppPlanCacheWriter, CacheService };
