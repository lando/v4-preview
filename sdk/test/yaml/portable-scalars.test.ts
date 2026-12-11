import { expect, test } from "bun:test";
import { YamlEmitError, quoteYamlScalar, yamlMappingKeyText } from "@lando/sdk/yaml";
import { parse } from "yaml";

const readers = [
  (text: string): unknown => parse(text, { version: "1.2", uniqueKeys: false }),
  (text: string): unknown => parse(text, { version: "1.1", uniqueKeys: false }),
  (text: string): unknown => Bun.YAML.parse(text),
] as const;

// A permissive parser may accept raw characters a different YAML reader rejects or folds.
const rawInPortableYaml = /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/u;
const codeUnits = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code));

test("a YAML scalar round-trips every non-surrogate UTF-16 code unit", () => {
  const expected = `${codeUnits.filter((unit) => unit.isWellFormed()).join("|")}🐛`;
  const document = `scalar: ${quoteYamlScalar(expected)}`;
  expect(document).not.toMatch(rawInPortableYaml);
  for (const read of readers) expect(read(document)).toEqual({ scalar: expected });
});

test.each([0, 0x4000, 0x8000, 0xc000])(
  "YAML mapping keys round-trip non-surrogate UTF-16 code units in the block starting at %i",
  (block) => {
    for (let start = block; start < block + 0x4000; start += 512) {
      const batch = codeUnits
        .slice(start, start + 512)
        .filter((unit) => unit.isWellFormed())
        .map((unit) => `a${unit}b`);
      if (start === 0) batch.push("a🐛b");
      if (batch.length === 0) continue;
      const document = batch.map((key) => `${yamlMappingKeyText(key, "")}: true`).join("\n");
      expect(document).not.toMatch(rawInPortableYaml);
      const expected = JSON.stringify(Object.fromEntries(batch.map((key) => [key, true])));
      for (const read of readers) expect(JSON.stringify(read(document))).toBe(expected);
    }
  },
);

test.each([
  ["scalar", quoteYamlScalar],
  ["mapping key", (key: string) => yamlMappingKeyText(key, "")],
] as const)("%s rejects every unpaired UTF-16 surrogate without emitting YAML", (_, emit) => {
  const accepted: number[] = [];
  for (let code = 0xd800; code <= 0xdfff; code += 1) {
    try {
      emit(`a${codeUnits[code]}b`);
      accepted.push(code);
    } catch (error) {
      if (!(error instanceof YamlEmitError)) throw error;
    }
  }
  expect(accepted).toEqual([]);
});

test.each([
  ["A".repeat(1024), true],
  ["A".repeat(1025), true],
  ["É".repeat(1022), false],
  ["\u0085".repeat(175), true],
] as const)("reads a long explicit or implicit key in a flow mapping", (key, explicit) => {
  const text = yamlMappingKeyText(key, "", "flow");
  const document = `{${text}: "value", sibling: true}`;
  expect(text.startsWith("? ")).toBe(explicit);
  for (const read of readers) expect(read(document)).toEqual({ [key]: "value", sibling: true });
});
