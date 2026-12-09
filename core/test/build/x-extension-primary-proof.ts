import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { REVIEWED_WHOLE_EXPRESSION_PATTERN } from "./x-extension-authoring-projection-proof.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const boolean = { type: "boolean" };
const string = { type: "string" };
const expression = { type: "string", pattern: REVIEWED_WHOLE_EXPRESSION_PATTERN };
const authoredBoolean = { anyOf: [expression, boolean] };
const directive = (value: JsonSchema, alternatives: readonly JsonSchema[]): JsonSchema => ({
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["_tag"],
      properties: { _tag: { type: "string", enum: ["LandofileOverride"] }, value },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["_tag"],
      properties: { _tag: { type: "string", enum: ["LandofileReset"] } },
    },
    ...alternatives,
  ],
});
const servicePrimary = [boolean, authoredBoolean, directive(authoredBoolean, [expression, boolean])];
export const landofilePrimary = string;
const fragmentPrimary = directive(string, [string]);

/** Replay the reviewed move from service-level boolean to app-level service name. */
export const evolveHistoricalPrimary = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const fields = next.properties;
    if (next.type !== "object" || !isJsonObject(fields)) return next;
    if (
      fields.type !== undefined &&
      fields.image !== undefined &&
      fields.ports !== undefined &&
      servicePrimary.some((field) => jsonEquals(field, fields.primary))
    ) {
      const { primary: _primary, ...kept } = fields;
      return { ...next, properties: kept };
    }
    if (
      fields.primary === undefined &&
      fields.services !== undefined &&
      fields.name !== undefined &&
      fields.tooling !== undefined &&
      fields.includes !== undefined
    ) {
      const field = [landofilePrimary, fragmentPrimary].find((schema) => jsonEquals(schema, fields.name));
      if (field !== undefined) return { ...next, properties: { ...fields, primary: field } };
    }
    return next;
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
