import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { compareArtifactSets, skippedFamilyNotices } from "../../../scripts/check-schema-compatibility.ts";
import {
  type CompatibilityException,
  type CompatibilityFinding,
  type JsonSchema,
  acceptCompatibilityExceptions,
  classifySchemaChange,
} from "../../../scripts/schema-compatibility/classifier.ts";
import { parseCompatibilityExceptions } from "../../../scripts/schema-compatibility/exceptions.ts";
import { suggestCompatibilityExceptions } from "../../../scripts/schema-compatibility/suggest-exceptions.ts";

const objectSchema = (
  properties: Readonly<Record<string, JsonSchema>>,
  required: ReadonlyArray<string> = [],
): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const reviewed = (
  surface: string,
  findings: ReadonlyArray<CompatibilityFinding>,
  justification: string,
): CompatibilityException => {
  const [only] = findings;
  if (only === undefined || findings.length !== 1) throw new Error("expected exactly one finding");
  return {
    fingerprint: only.fingerprint,
    changeKind: only.changeKind,
    locations: [{ surface, path: only.path }],
    justification,
  };
};

test("unsorted exceptions name the fix command, which produces byte-stable fingerprint order", async () => {
  const first = {
    fingerprint: `sha256:${"0".repeat(64)}`,
    changeKind: "property-added",
    locations: [{ surface: "schema:Config", path: "$.port" }],
    justification: "The port is optional.",
  };
  const last = { ...first, fingerprint: `sha256:${"f".repeat(64)}`, justification: "Reviewed separately." };
  const unsorted = JSON.stringify([last, first]);
  expect(() => parseCompatibilityExceptions(unsorted, "fixture")).toThrow("bun run fix:compat-exceptions");

  const root = await mkdtemp(join(tmpdir(), "lando-sort-exceptions-"));
  try {
    const path = join(root, "sdk/compatibility-exceptions.json");
    await Bun.write(path, unsorted);
    const script = resolve(import.meta.dir, "../../../scripts/schema-compatibility/exceptions.ts");
    const expected = `${JSON.stringify([first, last], null, 2)}\n`;
    for (let run = 0; run < 2; run++) {
      const result = Bun.spawnSync([process.execPath, script], { cwd: root });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(await Bun.file(path).text()).toBe(expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("schema compatibility classifier", () => {
  test.each([false, true, { type: "string" }] satisfies readonly (boolean | JsonSchema)[])(
    "recognizes tuple dialect equivalence with rest %j",
    (rest) => {
      const items = [{ type: "string" }, { type: "number" }];
      const before = { type: "array", items, additionalItems: rest };
      const after = { type: "array", prefixItems: items, items: rest };

      const findings = classifySchemaChange(before, after, "strict");

      expect(findings).toEqual([]);
    },
  );

  test("preserves tuple rest constraints across a dialect change", () => {
    const before = { type: "array", items: [{ type: "string" }], additionalItems: { type: "number" } };
    const after = { type: "array", prefixItems: [{ type: "string" }], items: false };

    const findings = classifySchemaChange(before, after, "strict");

    expect(findings.length).toBeGreaterThan(0);
  });

  test.each(["^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$", "^[a-z]+$", "^x-[\\s\\S]*?$", "__proto__"])(
    "recognizes the closed record representation of key pattern %s",
    (pattern) => {
      // Given the GuideFrontmatter.axes record shape with the same key and value constraints.
      const value = { type: "array", minItems: 1, items: { type: "string", pattern } };
      const before = {
        type: "object",
        propertyNames: { type: "string", pattern },
        additionalProperties: value,
      };
      const after = { type: "object", patternProperties: { [pattern]: value }, additionalProperties: false };
      // When the generator moves key validation into the closed pattern map.
      const findings = classifySchemaChange(before, after, "strict");
      // Then the representation change needs no exception.
      expect(findings).toEqual([]);
    },
  );

  test.each([
    ["declared key outside pattern", { properties: { name: { type: "string" } } }, {}],
    [
      "declared overlapping key escapes value constraint",
      { properties: { "x-name": { type: "number" } } },
      {},
    ],
    ["overlapping pattern bypasses fallback", { patternProperties: { "^x-a": { type: "number" } } }, {}],
    ["extra propertyNames restriction", { propertyNames: { pattern: "^x-", minLength: 5 } }, {}],
    ["open pattern record", {}, { additionalProperties: true }],
    ["changed value constraint", {}, { patternProperties: { "^x-": { type: "number" } } }],
    ["newline exclusion", {}, { patternProperties: { "^x-.*$": { type: "string" } } }],
    ["prototype key exclusion", { propertyNames: { pattern: "^x-", not: { const: "x-__proto__" } } }, {}],
  ] satisfies ReadonlyArray<readonly [string, JsonSchema, JsonSchema]>)(
    "keeps record-key differences unaccepted: %s",
    (_name, beforeExtra, afterExtra) => {
      // Given a pattern record with one real difference in key or value acceptance.
      const before = {
        propertyNames: { pattern: "^x-" },
        additionalProperties: { type: "string" },
        ...beforeExtra,
      };
      const after = {
        patternProperties: { "^x-": { type: "string" } },
        additionalProperties: false,
        ...beforeExtra,
        ...afterExtra,
      };
      Reflect.deleteProperty(after, "propertyNames");
      // When the two representations are compared.
      const findings = classifySchemaChange(before, after, "strict");
      // Then a generator rewrite cannot excuse the semantic difference.
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.every((entry) => entry.verdict === "unknown" && !entry.accepted)).toBe(true);
    },
  );

  test.each([
    [
      "definitions location",
      { $ref: "#/$defs/Text", $defs: { Text: { type: "string" } } },
      { $ref: "#/definitions/Text", definitions: { Text: { type: "string" } } },
    ],
    [
      "reference names",
      { $ref: "#/$defs/Text", $defs: { Text: { type: "string" } } },
      { $ref: "#/definitions/0", definitions: { "0": { type: "string" } } },
    ],
    [
      "generated check descriptions",
      { anyOf: [{ type: "number", minimum: 1, description: "a number" }] },
      { anyOf: [{ description: "a value greater than or equal to 1", minimum: 1, type: "number" }] },
    ],
    [
      "key order",
      { type: "object", properties: { a: { type: "string" }, b: { type: "number" } }, required: ["a", "b"] },
      { required: ["b", "a"], properties: { b: { type: "number" }, a: { type: "string" } }, type: "object" },
    ],
    ["enum order", { type: "string", enum: ["b", "a"] }, { enum: ["a", "b"], type: "string" }],
    [
      "recursive reference names",
      {
        $ref: "#/$defs/Node",
        $defs: { Node: { type: "object", properties: { next: { $ref: "#/$defs/Node" } } } },
      },
      {
        $ref: "#/definitions/0",
        definitions: { "0": { type: "object", properties: { next: { $ref: "#/definitions/0" } } } },
      },
    ],
  ] satisfies ReadonlyArray<readonly [string, JsonSchema, JsonSchema]>)(
    "ignores %s when constraints are unchanged",
    (_name, before, after) => {
      // Given equivalent documents emitted by different generators.
      // When their meaning is compared.
      const findings = classifySchemaChange(before, after, "input");
      // Then representation differences do not require compatibility exceptions.
      expect(findings).toEqual([]);
    },
  );

  test("detects a changed constraint behind renamed references", () => {
    // Given definitions whose names and constraints both changed.
    const before = { $ref: "#/$defs/Text", $defs: { Text: { type: "string" } } };
    const after = { $ref: "#/definitions/0", definitions: { "0": { type: "number" } } };
    // When compared through the same normalization as generator-only changes.
    const findings = classifySchemaChange(before, after, "input");
    // Then the changed accepted value type is still breaking.
    expect(findings).toEqual([expect.objectContaining({ verdict: "breaking", changeKind: "type-changed" })]);
  });

  test("classifies an optional input property addition as compatible", () => {
    const before = objectSchema({ name: { type: "string" } }, ["name"]);
    const after = objectSchema({ name: { type: "string" }, port: { type: "number" } }, ["name"]);

    const findings = classifySchemaChange(before, after, "input");

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "compatible", changeKind: "property-added", path: "$.port" }),
    ]);
  });

  test("classifies a required input property addition as breaking", () => {
    const before = objectSchema({ name: { type: "string" } }, ["name"]);
    const after = objectSchema({ name: { type: "string" }, port: { type: "number" } }, ["name", "port"]);

    const findings = classifySchemaChange(before, after, "input");

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "breaking", changeKind: "property-added", path: "$.port" }),
    ]);
  });

  test("classifies an output property removal as breaking", () => {
    const before = objectSchema({ name: { type: "string" }, port: { type: "number" } }, ["name"]);
    const after = objectSchema({ name: { type: "string" } }, ["name"]);

    const findings = classifySchemaChange(before, after, "output");

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "breaking", changeKind: "property-removed", path: "$.port" }),
    ]);
  });

  test("classifies an input enum narrowing as breaking", () => {
    const findings = classifySchemaChange(
      { type: "string", enum: ["alpha", "beta"] },
      { type: "string", enum: ["alpha"] },
      "input",
    );

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "breaking", changeKind: "enum-narrowed", path: "$" }),
    ]);
  });

  test("classifies an input enum widening as compatible", () => {
    const findings = classifySchemaChange(
      { type: "string", enum: ["alpha"] },
      { type: "string", enum: ["alpha", "beta"] },
      "input",
    );

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "compatible", changeKind: "enum-widened", path: "$" }),
    ]);
  });

  test("classifies optional to required on an input as breaking", () => {
    const before = objectSchema({ port: { type: "number" } });
    const after = objectSchema({ port: { type: "number" } }, ["port"]);

    const findings = classifySchemaChange(before, after, "input");

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "breaking", changeKind: "property-required", path: "$.port" }),
    ]);
  });

  test("classifies a changed union construct as unknown", () => {
    const findings = classifySchemaChange(
      { oneOf: [{ type: "string" }, { type: "number" }] },
      { oneOf: [{ type: "string" }, { type: "boolean" }] },
      "strict",
    );

    expect(findings).toEqual([
      expect.objectContaining({ verdict: "unknown", changeKind: "unsupported-construct", path: "$.anyOf" }),
    ]);
  });

  test("accepts only the exact breaking finding named by an exception", () => {
    const findings = classifySchemaChange(
      objectSchema({ name: { type: "string" }, port: { type: "number" } }),
      objectSchema({ name: { type: "string" } }),
      "output",
    );
    const exceptions: ReadonlyArray<CompatibilityException> = [
      reviewed("command:app:info", findings, "The command never populated this field."),
    ];

    const accepted = acceptCompatibilityExceptions("command:app:info", findings, exceptions);

    expect(accepted).toEqual([
      expect.objectContaining({ accepted: true, justification: exceptions[0]?.justification }),
    ]);
    expect(acceptCompatibilityExceptions("command:app:list", findings, exceptions)[0]?.accepted).toBe(false);
  });

  test("requires review for a different narrowing at an already accepted path", () => {
    // Given a reviewed narrowing of mode from a|b|c to a|b.
    const mode = (values: readonly string[]) => objectSchema({ mode: { type: "string", enum: values } });
    const first = classifySchemaChange(mode(["a", "b", "c"]), mode(["a", "b"]), "input");
    const exceptions = [reviewed("schema:Config", first, "Nothing ever wrote c.")];
    expect(acceptCompatibilityExceptions("schema:Config", first, exceptions)[0]?.accepted).toBe(true);

    // When a later change narrows the same path again.
    const second = classifySchemaChange(mode(["a", "b"]), mode(["a"]), "input");

    // Then the old review does not cover it.
    expect(second).toEqual([expect.objectContaining({ changeKind: "enum-narrowed", path: "$.mode" })]);
    expect(acceptCompatibilityExceptions("schema:Config", second, exceptions)[0]?.accepted).toBe(false);
  });

  test("one reviewed change covers every listed surface embedding the same subschema", () => {
    // Given one endpoint subschema change reported on two embedding surfaces.
    const endpoint = (port: JsonSchema) => objectSchema({ port });
    const embed = (port: JsonSchema) => ({ type: "array", items: endpoint(port) });
    const before = { type: "number" };
    const after = { anyOf: [{ type: "number" }, { type: "string", pattern: "^[0-9]+$" }] };
    const artifacts = (port: JsonSchema) =>
      new Map(
        ["schema:Proxy", "schema:Mailpit", "schema:Varnish"].map((surface) => [
          surface,
          { surface, polarity: "strict" as const, schema: objectSchema({ endpoints: embed(port) }) },
        ]),
      );
    const unreviewed = compareArtifactSets(artifacts(before), artifacts(after), { exceptions: [] });

    // When the printed suggestion lists two of them and is recorded.
    const [suggestion] = suggestCompatibilityExceptions(
      unreviewed.filter((entry) => entry.surface !== "schema:Varnish"),
      [],
    );
    if (suggestion === undefined) throw new Error("expected a suggestion");
    const exceptions = [{ ...suggestion, justification: "Ports accept numeric strings." }];
    const findings = compareArtifactSets(artifacts(before), artifacts(after), { exceptions });

    // Then one entry accepts both listed surfaces, and the unlisted one still needs review.
    expect(suggestion.locations).toEqual([
      { surface: "schema:Mailpit", path: "$.endpoints.items.port.anyOf" },
      { surface: "schema:Proxy", path: "$.endpoints.items.port.anyOf" },
    ]);
    expect(findings.map(({ surface, accepted }) => [surface, accepted])).toEqual([
      ["schema:Mailpit", true],
      ["schema:Proxy", true],
      ["schema:Varnish", false],
    ]);
  });

  test("prints a ready-to-paste entry that merges new locations into an existing review", () => {
    // Given a recorded review and an unreviewed second surface with the same change.
    const findings = classifySchemaChange(
      objectSchema({ name: { type: "string" }, port: { type: "number" } }),
      objectSchema({ name: { type: "string" } }),
      "output",
    );
    const existing = reviewed("command:app:info", findings, "The command never populated this field.");
    const located = ["command:app:info", "command:app:list"].flatMap((surface) =>
      acceptCompatibilityExceptions(surface, findings, [existing]).map((entry) => ({ ...entry, surface })),
    );

    // When suggestions are built for what remains unreviewed.
    const suggestions = suggestCompatibilityExceptions(located, [existing]);

    // Then the suggestion replaces the entry with both locations, and a new change needs a justification.
    expect(suggestions).toEqual([
      {
        ...existing,
        locations: [...existing.locations, { surface: "command:app:list", path: "$.port" }],
      },
    ]);
    const fresh = suggestCompatibilityExceptions(located, []);
    expect(fresh.map((entry) => entry.justification)).toEqual([""]);
    expect(() => parseCompatibilityExceptions(JSON.stringify(fresh), "fixture")).toThrow();
    expect(parseCompatibilityExceptions(JSON.stringify(suggestions), "fixture")).toEqual(suggestions);
  });

  test("counts every current surface skipped when a base artifact family is unavailable", () => {
    const schema = objectSchema({ name: { type: "string" } });
    const artifacts = new Map([
      ["schema:Config", { surface: "schema:Config", polarity: "input" as const, schema }],
      ["command:app:info", { surface: "command:app:info", polarity: "output" as const, schema }],
      ["command:app:list", { surface: "command:app:list", polarity: "output" as const, schema }],
    ]);

    const notices = skippedFamilyNotices(artifacts, "origin/main", ["command"]);

    expect(notices).toEqual([
      {
        family: "command",
        count: 2,
        generatorPath: "scripts/build-schema-snapshot.ts",
        baseRef: "origin/main",
      },
    ]);
  });
});
