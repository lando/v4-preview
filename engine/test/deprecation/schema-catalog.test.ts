import { expect, test } from "bun:test";

import {
  JSON_SCHEMA_NAMES,
  deprecateField,
  getJsonSchema,
  schemaDeprecationsFromJsonSchema,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { collectPublicSchemaDeprecations } from "../../src/deprecation/plugin-registry.ts";

test("registers deprecated public schemas directly without a generated deprecation table", () => {
  const expected = JSON_SCHEMA_NAMES.flatMap((schemaName) =>
    schemaDeprecationsFromJsonSchema(getJsonSchema(schemaName)).map(({ path, notice }) => ({
      source: "schema-walk" as const,
      kind: "schema-field" as const,
      id: `${schemaName}${path}`,
      notice,
    })),
  );

  expect(collectPublicSchemaDeprecations()).toEqual(expected);
});

test("walks nested deprecated fields directly from schema ASTs", () => {
  const notice = { since: "4.2.0", severity: "warn" as const, note: "Use modern." };
  const sample = Schema.Struct({
    legacy: deprecateField(Schema.optionalKey(Schema.String), notice),
  });

  expect(collectPublicSchemaDeprecations({ Sample: sample })).toEqual([
    { source: "schema-walk", kind: "schema-field", id: "Sample$.properties.legacy", notice },
  ]);
});
