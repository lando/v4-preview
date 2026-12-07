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

  test("generated ordinary JSON records have canonical ordering and round-trip", async () => {
    const leaf = Arbitrary.schema(
      Schema.Union([
        Schema.Literals(["alpha", "two words", "é", "日本", "🌿", 0, 1, -1, 42, true, false]),
        Schema.Null,
      ]),
    );
    const items = Arbitrary.array(leaf, { minLength: 1, maxLength: 5 });
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(
        Arbitrary.all([leaf, leaf, leaf, leaf, items]),
        ([ten, two, a, z, generatedItems]) => {
          // Distinguishable endpoints make reordered arrays observable even when generated items repeat.
          const sequence = ["first", ...generatedItems, "last"];
          const forward = { meta: { z, a }, items: sequence, "2": two, "10": ten };
          const reverse = { "10": ten, "2": two, items: sequence, meta: { a, z } };
          // Spell out the expected key order instead of reproducing the production sorting algorithm.
          const expected = `{"10":${JSON.stringify(ten)},"2":${JSON.stringify(two)},"items":${JSON.stringify(sequence)},"meta":{"a":${JSON.stringify(a)},"z":${JSON.stringify(z)}}}`;
          try {
            const actual = canonicalJson(forward);
            return (
              actual === expected &&
              canonicalJson(reverse) === expected &&
              canonicalJson(JSON.parse(actual)) === expected
            );
          } catch {
            return false;
          }
        },
        { seed: 2602, runs: 3000, concurrency: 1 },
      ),
    );
    expect(result._tag, Arbitrary.formatCheckFailure(result)).toBe("Passed");
    if (result._tag === "Passed") {
      expect(result.runs).toBe(3000);
      expect(result.discards).toBe(0);
    }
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
