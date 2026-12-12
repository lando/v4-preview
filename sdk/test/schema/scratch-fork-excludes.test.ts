import { expect, test } from "bun:test";
import { ScratchForkExcludes, ScratchForkPattern, getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decodePattern = Schema.decodeUnknownResult(ScratchForkPattern);
const decodeExcludes = Schema.decodeUnknownResult(ScratchForkExcludes);

test.each([" ./build ", "{dist,cache}/", "{{ cache }}/", "${cache}/", `${"界".repeat(170)}ab`])(
  "a valid scratch fork pattern is preserved as literal text (%#)",
  (pattern) => {
    expect<string>(Result.getOrThrow(decodePattern(pattern))).toBe(pattern);
  },
);

test.each(["", " ", "/", "//", "./", ".//", "a\0b", "a\nb", "a\u0085b", "界".repeat(171), "!cache/"])(
  "the standalone pattern schema rejects an invalid scratch fork pattern (%#)",
  (pattern) => {
    expect(Result.isFailure(decodePattern(pattern))).toBe(true);
  },
);

test("the scratch fork exclusion list accepts up to 128 patterns", () => {
  const patterns = Array.from({ length: 128 }, (_, index) => `dir-${index}/`);

  expect<readonly string[]>(Result.getOrThrow(decodeExcludes(patterns))).toEqual(patterns);
});

test("the scratch fork exclusion list rejects more than 128 patterns", () => {
  const patterns = Array.from({ length: 129 }, (_, index) => `dir-${index}/`);

  expect(Result.isFailure(decodeExcludes(patterns))).toBe(true);
});

test("the scratch fork exclusion list rejects an invalid member", () => {
  expect(Result.isFailure(decodeExcludes(["build/", "!cache/"]))).toBe(true);
});

test("the published scratch fork exclusion list describes its bounds", () => {
  expect(getJsonSchemaWithDeprecations(ScratchForkExcludes)).toMatchObject({
    type: "array",
    maxItems: 128,
    items: { type: "string", maxLength: 512 },
  });
});
