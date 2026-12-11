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
import { Arbitrary, Effect, Schema } from "effect";
import { parse } from "yaml";

test("quoteYamlScalar always double-quotes with JSON escapes", () => {
  // Given: strings with quotes, whitespace, backslashes, and a control character.
  const values = ["plain", "", '"q"', "line\nbreak", "\ttab", "back\\slash", "\u0001"];
  // When / Then: quoting produces the JSON-escaped double-quoted scalar.
  for (const value of values) expect(quoteYamlScalar(value)).toBe(JSON.stringify(value));
  expect(quoteYamlScalar("\u0001")).toBe('"\\u0001"');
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

test("generated well-formed YAML keys and scalar values round-trip across readers", async () => {
  const fragment = Arbitrary.schema(
    Schema.Literals([
      ...yamlRoundTripCorpus,
      ...":?#[]{},&*!|>'\"\\%@`~- \t\n\r\0\u007f\u0085\u00a0\u2028\u2029\ufeff",
      "0o7",
      "0b1",
      "1:30",
      "e0",
      "<<",
      "é",
      "日本",
      "🌿",
      "__proto__",
    ]),
  );
  const ordinary = Arbitrary.schema(Schema.String).pipe(Arbitrary.map((value) => value.toWellFormed()));
  const adversarial = Arbitrary.array(fragment, { maxLength: 5 }).pipe(
    Arbitrary.map((parts) => parts.join("")),
  );
  const string = Arbitrary.schema(Schema.Boolean).pipe(
    Arbitrary.flatMap((special) => (special ? adversarial : ordinary)),
  );
  const readers = [
    { name: "YAML 1.2", read: (doc: string): unknown => parse(doc, { version: "1.2", uniqueKeys: false }) },
    { name: "YAML 1.1", read: (doc: string): unknown => parse(doc, { version: "1.1", uniqueKeys: false }) },
    { name: "Bun.YAML", read: (doc: string): unknown => Bun.YAML.parse(doc) },
    { name: "Lando", read: (doc: string) => yamlDocumentValue(readYamlDocument(doc, PLAIN_YAML_POLICY)) },
  ];
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      Arbitrary.all([string, string]),
      ([key, value]) =>
        Effect.try({
          try: () => {
            const text = yamlScalarText(value);
            for (const { name, read } of readers) {
              const assertRead = (doc: string, expected: unknown) =>
                expect(read(doc), `${name}: ${doc}`).toStrictEqual(expected);
              const assertEntries = (doc: string) => {
                const parsed = read(doc);
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                  throw new Error(`${name}: expected mapping for ${doc}`);
                expect(Object.entries(parsed), `${name}: ${doc}`).toStrictEqual([[key, value]]);
              };
              assertRead(`k: ${text}\n`, { k: value });
              assertRead(
                name === "Lando" ? `k:\n  - ${text}\n` : `- ${text}\n`,
                name === "Lando" ? { k: [value] } : [value],
              );
              // Bun.YAML has a known quoted merge-key limitation (#3286).
              if (name === "Bun.YAML" && key === "<<") continue;
              assertEntries(`${yamlMappingKeyText(key, "")}: ${text}\n`);
              if (name !== "Lando") assertEntries(`{${yamlMappingKeyText(key, "", "flow")}: ${text}}`);
            }
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: 2601, runs: 3000, concurrency: 1 },
    ),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  expect(result).toMatchObject({ runs: 3000, discards: 0 });
});
