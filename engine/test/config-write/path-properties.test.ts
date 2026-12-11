import { expect, test } from "bun:test";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { getAtPath, resolveSelector, setAtPath, unsetAtPath } from "../../src/config-write/dot-path.ts";
import { parseConfigPath } from "../../src/config-write/selector.ts";

const key = Schema.Union([
  Schema.String,
  Schema.Literals(["", "0", "1", "01", "+", "a=b", "a.b", '"', "\\", "[0]", "__proto__", "constructor"]),
]);
const segment = Arbitrary.schema(
  Schema.Union([
    key,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
    Schema.Literals([0, 1, Number.MAX_SAFE_INTEGER]),
  ]),
);
const smallSegment = Arbitrary.schema(
  Schema.Union([key, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))]),
);
const leaf = Arbitrary.schema(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]));

test("formatted non-empty paths resolve unchanged through parseConfigPath and resolveSelector even against nested arrays", async () => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      Arbitrary.array(segment, { minLength: 1, maxLength: 8 }),
      (path) =>
        Effect.try({
          try: () => {
            const formatted = formatValidationIssuePath(path);
            expect(parseConfigPath(formatted, "/app/.lando.yml"), formatted).toEqual(Result.succeed(path));
            expect(parseConfigPath(formatted, "/app/.lando.yml", "set"), formatted).toEqual(
              Result.succeed(path),
            );
            expect(resolveSelector([[["leaf"]]], formatted), formatted).toStrictEqual({
              _tag: "Resolved",
              path,
              selected: [],
            });
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: 2606, runs: 3000, concurrency: 1 },
    ),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  expect(result).toMatchObject({ runs: 3000, discards: 0 });
});

test("setAtPath, getAtPath, and unsetAtPath round-trip values at generated formatted paths", async () => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      Arbitrary.all([Arbitrary.array(smallSegment, { minLength: 1, maxLength: 5 }), leaf]),
      ([path, leafValue]) =>
        Effect.try({
          try: () => {
            const selector = formatValidationIssuePath(path);
            const updated = setAtPath({}, selector, leafValue);
            expect(Bun.deepEquals(getAtPath(updated, selector), leafValue, true), selector).toBe(true);
            expect(Object.getPrototypeOf(updated)).toBe(
              typeof path[0] === "number" ? Array.prototype : Object.prototype,
            );

            const removed = unsetAtPath(updated, selector);
            expect(removed.changed, selector).toBe(true);
            expect(getAtPath(removed.next, selector), selector).toBeUndefined();
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: 2607, runs: 1500, concurrency: 1 },
    ),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  expect(result).toMatchObject({ runs: 1500, discards: 0 });
});
