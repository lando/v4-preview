import { Option, Schema } from "effect";

/**
 * Decides whether a durable record write would change what is stored, so a writer can
 * return `Keep` from `StateBucket.mutate` instead of rewriting identical bytes.
 *
 * Values are compared by their encoded payload, the data a bucket persists. A value read
 * through `onVersionMismatch` still sits in an older envelope on disk, so `migrated`
 * marks it and it always counts as changed: the write moves the file to the current
 * version.
 */
export const makeUnchangedWriteCheck = <A extends object, I>(schema: Schema.Codec<A, I>) => {
  const migratedValues = new WeakSet<A>();
  const encode = Schema.encodeOption(schema);
  const payload = (value: A): string | undefined =>
    Option.match(encode(value), { onNone: () => undefined, onSome: (encoded) => JSON.stringify(encoded) });
  return {
    migrated: (value: A): A => {
      migratedValues.add(value);
      return value;
    },
    unchanged: (current: A | null, next: A): boolean => {
      if (current === null || migratedValues.has(current)) return false;
      const stored = payload(current);
      return stored !== undefined && stored === payload(next);
    },
  };
};
