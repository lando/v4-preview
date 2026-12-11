import { describe, expect, test } from "bun:test";

import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { canonicalJson as recipeCanonicalJson } from "@lando/sdk/recipes";
import { Arbitrary, Schema } from "effect";
import { checkProperty } from "../../../test/property.ts";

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

  test("canonicalJson is key-order independent, UTF-16 sorted, and round-trip idempotent for generated JSON", () => {
    const hole = Symbol("hole");
    type Tree =
      | string
      | number
      | boolean
      | null
      | undefined
      | { readonly kind: "array"; readonly items: readonly (Tree | typeof hole)[] }
      | { readonly kind: "object"; readonly entries: readonly (readonly [string, Tree, number])[] };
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
      const slot = Arbitrary.schema(Schema.Boolean).pipe(
        Arbitrary.flatMap(
          (present): Arbitrary.Arbitrary<Tree | typeof hole> =>
            present ? child : Arbitrary.schema(Schema.UniqueSymbol(hole)),
        ),
      );
      const array = Arbitrary.array(slot, { maxLength: 4 }).pipe(
        Arbitrary.map((items): Tree => ({ kind: "array", items })),
      );
      const object = Arbitrary.array(Arbitrary.all([key, child, Arbitrary.schema(Schema.Int)]), {
        maxLength: 5,
      }).pipe(Arbitrary.map((entries): Tree => ({ kind: "object", entries })));
      return Arbitrary.schema(Schema.Literals(["leaf", "array", "object"])).pipe(
        Arbitrary.flatMap((kind): Arbitrary.Arbitrary<Tree> => ({ leaf, array, object })[kind]),
      );
    };
    const materialize = (value: Tree, order: "forward" | "reversed" | "permuted"): unknown => {
      if (value === null || typeof value !== "object") return value;
      switch (value.kind) {
        case "array": {
          const items: unknown[] = Array(value.items.length);
          for (const [index, item] of value.items.entries()) {
            if (item !== hole) items[index] = materialize(item, order);
          }
          return items;
        }
        case "object": {
          // Resolve duplicate keys before changing insertion order so the last authored value wins.
          const entries = [...new Map(value.entries.map(([key, item, rank]) => [key, { item, rank }]))];
          switch (order) {
            case "forward":
              break;
            case "reversed":
              entries.reverse();
              break;
            case "permuted":
              entries.sort(([, a], [, b]) => a.rank - b.rank);
              break;
            default:
              return order satisfies never;
          }
          const record: Record<string, unknown> = Object.create(null);
          for (const [key, { item }] of entries) record[key] = materialize(item, order);
          return record;
        }
        default:
          return value satisfies never;
      }
    };
    return checkProperty(tree(2), { seed: 2602, runs: 3000 }, (value) => {
      const forward = materialize(value, "forward");
      const text = canonicalJson(forward);
      expect(canonicalJson(materialize(value, "reversed")), "reversed insertion order").toBe(text);
      expect(canonicalJson(materialize(value, "permuted")), "generated insertion order").toBe(text);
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
          if (prevKey !== undefined && prevKey >= key) {
            throw new Error(`Wrong UTF-16 key order: ${JSON.stringify(prevKey)}, ${token}`);
          }
          previous[previous.length - 1] = key;
        }
      }
      expect(consumed, "compact JSON").toBe(text.length);
      expect(parsed, "JSON semantics").toStrictEqual(JSON.parse(JSON.stringify(forward) ?? "null"));
      expect(canonicalJson(parsed), "round-trip idempotence").toBe(text);
    });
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
