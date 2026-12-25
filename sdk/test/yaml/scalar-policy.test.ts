import { expect, test } from "bun:test";
import { yamlRoundTripCorpus } from "@lando/sdk/test";
import {
  PLAIN_YAML_POLICY,
  isYamlPlainSafe,
  quoteYamlScalar,
  readYamlDocument,
  yamlDocumentValue,
  yamlMappingKeyText,
  yamlScalarText,
} from "@lando/sdk/yaml";
import { Arbitrary } from "effect";
import { parse } from "yaml";
import { checkProperty } from "../../../test/property.ts";
import { yamlKey, yamlText } from "./property-inputs.ts";

test.each(['{{ eq(recipe.webserver, "nginx") }}', " C:\\path\\ # name: $HOME ", '\\n\\"\\', '"q"'])(
  "block values show literal quotes and backslashes in %j without changing keys or content",
  (value) => {
    expect(quoteYamlScalar(value)).toBe(`'${value}'`);
    expect(yamlMappingKeyText(value, "")).toBe(JSON.stringify(value));
    expect(yamlMappingKeyText(value, "", "flow")).toBe(JSON.stringify(value));
    const text = yamlScalarText(value);
    const doc = readYamlDocument(`k: ${text} # note\nlist:\n  - ${text}\n`, PLAIN_YAML_POLICY);
    expect(yamlDocumentValue(doc)).toEqual({ k: value, list: [value] });
  },
);

test("other quoted values keep double quotes and portable escapes", () => {
  const values = ["plain", "", 'it\'s "quoted"', "line\n\\break", '\t"tab', "back\\'slash", "\u0001"];
  for (const value of values) expect(quoteYamlScalar(value)).toBe(JSON.stringify(value));
  for (const code of ["007f", "0085", "2028", "2029", "feff", "fffe", "ffff"]) {
    expect(quoteYamlScalar(`"${String.fromCharCode(Number.parseInt(code, 16))}`)).toBe(`"\\"\\u${code}"`);
  }
});

test("isYamlPlainSafe rejects the Bun.YAML core danger list", () => {
  // Given: core-resolved values, indicators, and shapes outside the allowlist.
  const values = [
    "",
    "~",
    "foo:",
    "true",
    "True",
    "TRUE",
    "false",
    "False",
    "FALSE",
    "null",
    "Null",
    "NULL",
    "yes",
    "no",
    "on",
    "off",
    "y",
    "n",
    "0",
    "-1",
    "+5",
    "007",
    "0x10",
    "0o17",
    "-0xAF",
    "+0o17",
    "0b101",
    "0X1F",
    "12_000",
    "2026-09-19",
    "1:30",
    "e0",
    "1.0",
    ".5",
    "1e5",
    "1.",
    "-.5e-2",
    ".inf",
    ".Inf",
    ".INF",
    "-.Inf",
    "+.INF",
    ".nan",
    ".NaN",
    ".NAN",
    "-",
    ":",
    "?",
    "---",
    "...",
    "[redacted]",
    "a: b",
    "*anchor",
    "&anchor",
    "!tag",
    "%dir",
    "@at",
    "#hash",
    "a#b",
    "|",
    ">",
    "[x]",
    "{x}",
    "'q'",
    '"dq"',
    " lead",
    "trail ",
    "\ttab",
    "line\nbreak",
    "back\\slash",
    "\u0001",
    "--flag=1",
  ];
  // When / Then: the fail-closed policy rejects each value.
  for (const value of values) expect(isYamlPlainSafe(value), JSON.stringify(value)).toBe(false);
});

test("isYamlPlainSafe keeps the fixture-critical plain set", () => {
  // Given: fixture spellings within the exact allowlist (which excludes a#b).
  const values = ["8080:80", ":host", "./x", "/abs", "docker.io/n:1", "--", "a-b_c.d"];
  // When / Then: each spelling stays plain.
  for (const value of values) expect(isYamlPlainSafe(value), value).toBe(true);
});

test.each([".", "+.", "-.", ".e1", ".e+1"])("preserves %j as a string under YAML 1.1", (value) => {
  const document = `k: ${yamlScalarText(value)}`;
  expect(parse(document, { version: "1.1" })).toEqual({ k: value });
  expect(parse(document)).toEqual({ k: value });
  expect(Bun.YAML.parse(document)).toEqual({ k: value });
});

test("yamlScalarText emits plain iff Bun.YAML.parse returns the identical string", () => {
  // Given: the shared danger-value corpus.
  for (const value of yamlRoundTripCorpus) {
    // When: the policy emits a value in mapping and sequence contexts.
    const text = yamlScalarText(value);
    // Then: both YAML parses preserve the string, and quoting follows the predicate.
    expect(Bun.YAML.parse(`k: ${text}`)).toEqual({ k: value });
    expect(Bun.YAML.parse(`- ${text}`)).toEqual([value]);
    expect(text).toBe(isYamlPlainSafe(value) ? value : quoteYamlScalar(value));
  }
});

test("yamlMappingKeyText quotes ambiguous and non-allowlisted keys", () => {
  // Given: ambiguous keys and allowlisted keys.
  const quoted = ["true", "Yes", "no", "on", "off", "y", "n", "Null", "8080", "a b", "a:b", "", "<<", "foo:"];
  const plain = ["db", "telemetry.enabled", "x_y/z"];
  // When / Then: keys use their stricter ambiguity policy.
  for (const key of quoted) expect(yamlMappingKeyText(key, "")).toBe(JSON.stringify(key));
  for (const key of plain) expect(yamlMappingKeyText(key, "")).toBe(key);
});

test("generated well-formed YAML keys and scalar values round-trip across readers", () => {
  const readers = [
    { name: "YAML 1.2", read: (doc: string): unknown => parse(doc, { version: "1.2", uniqueKeys: false }) },
    { name: "YAML 1.1", read: (doc: string): unknown => parse(doc, { version: "1.1", uniqueKeys: false }) },
    { name: "Bun.YAML", read: (doc: string): unknown => Bun.YAML.parse(doc) },
    { name: "Lando", read: (doc: string) => yamlDocumentValue(readYamlDocument(doc, PLAIN_YAML_POLICY)) },
  ];
  return checkProperty(
    Arbitrary.all([yamlKey, yamlText]),
    { seed: 2601, runs: 3000 },
    ([{ key, boundary }, value]) => {
      const text = yamlScalarText(value);
      const record = { [key]: value };
      const blockKey = yamlMappingKeyText(key, "");
      const flowKey = yamlMappingKeyText(key, "", "flow");
      if (boundary !== undefined) {
        expect(blockKey.startsWith("? "), "explicit block key").toBe(boundary.block > 1024);
        expect(flowKey.startsWith("? "), "explicit flow key").toBe(boundary.flow > 1024);
      }
      for (const { name, read } of readers) {
        expect(read(`k: ${text}\n`), `${name}: mapping value`).toStrictEqual({ k: value });
        if (name === "Lando") {
          expect(read(`k:\n  - ${text}\n`), `${name}: sequence under mapping`).toStrictEqual({ k: [value] });
        } else {
          expect(read(`- ${text}\n`), `${name}: sequence root`).toStrictEqual([value]);
        }
        // Bun.YAML has a known quoted merge-key limitation (#3286).
        if (name === "Bun.YAML" && key === "<<") continue;
        expect(read(`${blockKey}: ${text}\n`), `${name}: block key`).toStrictEqual(record);
        if (name !== "Lando") {
          expect(read(`{${flowKey}: ${text}}`), `${name}: flow key`).toStrictEqual(record);
        }
        if (boundary !== undefined) {
          expect(
            read(`items:\n  - ${yamlMappingKeyText(key, "    ")}: ${text}\n    other: true\n`),
            `${name}: sequence-item key`,
          ).toStrictEqual({ items: [{ ...record, other: true }] });
        }
      }
    },
  );
});
