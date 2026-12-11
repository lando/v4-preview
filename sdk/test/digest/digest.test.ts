import { describe, expect, test } from "bun:test";

import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { canonicalJson as recipeCanonicalJson } from "@lando/sdk/recipes";
import { Arbitrary, Effect, Schema } from "effect";

describe("sha256Hex", () => {
  test("hashes a string to the FIPS 180-2 abc vector", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("hashes bytes identically to the equivalent string", () => {
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });
});

describe("canonicalJson", () => {
  test("sorts object keys recursively while preserving array order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });

  test("orders keys by UTF-16 code unit, not locale", () => {
    expect(canonicalJson({ a: 2, B: 1, 日本: 3, é: 4, z: null, "2": "two", "10": "ten" })).toBe(
      '{"10":"ten","2":"two","B":1,"a":2,"z":null,"é":4,"日本":3}',
    );
  });

  test("canonicalJson is key-order independent, UTF-16 sorted, and round-trip idempotent for generated JSON", async () => {
    type Tree =
      | string
      | number
      | boolean
      | null
      | undefined
      | { readonly kind: "array"; readonly items: readonly Tree[] }
      | { readonly kind: "object"; readonly entries: readonly (readonly [string, Tree])[] };
    const leaf = Arbitrary.schema(
      Schema.Union([
        Schema.String,
        Schema.Finite,
        Schema.Boolean,
        Schema.Null,
        Schema.Undefined,
        Schema.Literals([
          -0,
          0,
          1.5,
          1e21,
          1e-7,
          Number.MAX_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER,
          "alpha",
          "é",
          "日本",
          "🌿",
          '"\\\\',
        ]),
      ]),
    );
    const key = Arbitrary.schema(
      Schema.Union([
        Schema.String,
        Schema.Literals([
          "",
          "a",
          "B",
          "z",
          "0",
          "2",
          "10",
          "é",
          "日本",
          "🌿",
          '"',
          "\\",
          "\n",
          "\0",
          "__proto__",
        ]),
      ]),
    );
    const tree = (depth: number): Arbitrary.Arbitrary<Tree> => {
      if (depth === 0) return leaf;
      const child = tree(depth - 1);
      const array = Arbitrary.array(child, { maxLength: 4 }).pipe(
        Arbitrary.map((items): Tree => ({ kind: "array", items })),
      );
      const object = Arbitrary.array(Arbitrary.all([key, child]), { maxLength: 5 }).pipe(
        Arbitrary.map((entries): Tree => ({ kind: "object", entries })),
      );
      return Arbitrary.schema(Schema.Literals(["leaf", "array", "object"])).pipe(
        Arbitrary.flatMap((kind): Arbitrary.Arbitrary<Tree> => ({ leaf, array, object })[kind]),
      );
    };
    const materialize = (value: Tree, order: "forward" | "reversed" | "rotated"): unknown => {
      if (value === null || typeof value !== "object") return value;
      switch (value.kind) {
        case "array":
          return value.items.map((item) => materialize(item, order));
        case "object": {
          const entries = [...new Map(value.entries)];
          switch (order) {
            case "forward":
              break;
            case "reversed":
              entries.reverse();
              break;
            case "rotated":
              entries.push(...entries.splice(0, 1));
              break;
            default:
              return order satisfies never;
          }
          const record: Record<string, unknown> = Object.create(null);
          for (const [key, item] of entries) record[key] = materialize(item, order);
          return record;
        }
        default:
          return value satisfies never;
      }
    };
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(
        tree(2),
        (value) =>
          Effect.try({
            try: () => {
              const forward = materialize(value, "forward");
              const text = canonicalJson(forward);
              expect(canonicalJson(materialize(value, "reversed")), "reversed insertion order").toBe(text);
              expect(canonicalJson(materialize(value, "rotated")), "rotated insertion order").toBe(text);
              const parsed: unknown = JSON.parse(text);
              // Scan tokens in wire order; JSON.parse would reorder integer-like keys.
              const previous: (string | undefined)[] = [];
              let consumed = 0;
              for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^{}[\]:,"\s]+/gy)) {
                consumed += token.length;
                if (token === "{") previous.push(undefined);
                else if (token === "}") previous.pop();
                else if (token.startsWith('"') && text[consumed] === ":") {
                  const key: string = JSON.parse(token);
                  const prevKey = previous.at(-1);
                  expect(prevKey === undefined || prevKey < key, `UTF-16 key order: ${text}`).toBe(true);
                  previous[previous.length - 1] = key;
                }
              }
              expect(consumed, `compact JSON: ${text}`).toBe(text.length);
              expect(
                Bun.deepEquals(parsed, JSON.parse(JSON.stringify(forward) ?? "null"), true),
                "JSON semantics",
              ).toBe(true);
              expect(canonicalJson(parsed), "round-trip idempotence").toBe(text);
              return true;
            },
            catch: (error) => (error instanceof Error ? error.message : String(error)),
          }),
        { seed: 2602, runs: 3000, concurrency: 1 },
      ),
    );
    expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
    expect(result).toMatchObject({ runs: 3000, discards: 0 });
  });

  test("omits undefined properties and nulls undefined array slots", () => {
    expect(canonicalJson({ x: undefined, y: [undefined, 1.5, -0, 1e21] })).toBe('{"y":[null,1.5,0,1e+21]}');
  });

  test("is the same function the recipes surface re-exports", () => {
    expect(recipeCanonicalJson).toBe(canonicalJson);
  });

  test("nulls sparse slots when an array has holes and explicit undefined values", () => {
    const values: unknown[] = Array(4);
    values[1] = undefined;
    values[3] = "last";
    const text = canonicalJson(values);
    expect(text).toBe('[null,null,null,"last"]');
    expect(JSON.parse(text)).toEqual([null, null, null, "last"]);
  });
});
