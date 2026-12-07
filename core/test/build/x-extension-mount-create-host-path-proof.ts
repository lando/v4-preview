import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { REVIEWED_WHOLE_EXPRESSION_PATTERN } from "./x-extension-authoring-projection-proof.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const historicalKeys = ["excludes", "includes", "readOnly", "source", "target", "type"];
const boolean = { type: "boolean" };
const expression = { type: "string", pattern: REVIEWED_WHOLE_EXPRESSION_PATTERN };
const authored = { anyOf: [expression, boolean] };
const directive = {
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["_tag"],
      properties: { _tag: { type: "string", enum: ["LandofileOverride"] }, value: authored },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["_tag"],
      properties: { _tag: { type: "string", enum: ["LandofileReset"] } },
    },
    expression,
    boolean,
  ],
};
const reviewedFields = [boolean, authored, directive];

/** Replay the optional mount flag without importing any live schema. */
export const evolveHistoricalMountCreateHostPath = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const properties = value.properties;
    if (
      value.type === "object" &&
      value.additionalProperties === false &&
      isJsonObject(properties) &&
      jsonEquals(Object.keys(properties).sort(), historicalKeys)
    ) {
      // readOnly witnesses which of the reviewed boolean projections this mount uses.
      const field = reviewedFields.find((schema) => jsonEquals(schema, properties.readOnly));
      if (field !== undefined) return { ...value, properties: { ...properties, createHostPath: field } };
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
