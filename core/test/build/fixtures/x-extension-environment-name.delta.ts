import { getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Schema } from "effect";
import { normalizeJsonSchema } from "../../../../scripts/schema-compatibility/normalize.ts";
import { wireObject } from "../x-extension-wire-proof.ts";

// Independently freeze the environment-name narrowing from #3046; never import the live
// environment input. Each name check publishes one propertyNames pattern, as reviewed.
// Authoring projections slot values, never names, so one bare projection covers every mode.
const nameCheck = (pattern: string) =>
  Schema.makeFilter(() => true, {
    "~structural": true,
    toJsonSchema: () => ({ propertyNames: { pattern } }),
  });
const nonempty = nameCheck("^[\\s\\S]");
const unreserved = nameCheck("^(?!__proto__(?![\\s\\S]))");
const assignable = nameCheck("^[^=]*$");
const map = Schema.Record(Schema.String, Schema.String);

const nameChecks = (schema: Schema.Top) => {
  const { patternProperties, allOf } = normalizeJsonSchema(
    wireObject(getJsonSchemaWithDeprecations(schema, { onExcessProperty: "error" })),
  );
  if (!Array.isArray(allOf)) throw new TypeError("Expected the frozen name checks under allOf");
  return { names: Object.keys(wireObject(patternProperties)), allOf };
};

const before = nameChecks(map.check(nonempty, unreserved));
const after = nameChecks(map.check(nonempty, unreserved, assignable));
export const environmentNameDelta = { names: before.names, before: before.allOf, after: after.allOf };
