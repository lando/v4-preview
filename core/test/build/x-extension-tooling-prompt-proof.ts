import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const FLAG_KEYS = "alias,boolean,choices,default,deprecated,description,required,sensitive";
const ARG_KEYS = "choices,default,deprecated,description,order,required,sensitive";

const string = { type: "string" };
const object = (properties: Record<string, JsonValue>, required: ReadonlyArray<string>): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  properties,
  ...(required.length === 0 ? {} : { required: [...required] }),
});
const directive = (value: JsonSchema, required: boolean): JsonSchema => ({
  anyOf: [
    object(
      { _tag: { enum: ["LandofileOverride"], type: "string" }, value },
      required ? ["_tag", "value"] : ["_tag"],
    ),
    object({ _tag: { enum: ["LandofileReset"], type: "string" } }, ["_tag"]),
    ...(Array.isArray(value.anyOf) ? value.anyOf : [value]),
  ],
});
const expression = {
  type: "string",
  pattern: "^\\{\\{(?!#)-?(?:(?!\\{\\{|\\}\\})[\\s\\S])+?-?\\}\\}(?![\\s\\S])",
};
const barePrompt = object({ message: string }, ["message"]);
const directivePrompt = directive(
  { anyOf: [object({ message: directive(string, true) }, []), expression] },
  false,
);

/** Replay the optional closed prompt object without importing the live schema or its artifacts. */
export const evolveHistoricalToolingPrompt = (
  historical: JsonSchema,
  projection: "bare" | "directive",
): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const properties = next.properties;
    if (value.type !== "object" || value.additionalProperties !== false || !isJsonObject(properties))
      return next;
    const keys = Object.keys(properties).sort().join(",");
    if (keys !== FLAG_KEYS && keys !== ARG_KEYS) return next;
    return {
      ...next,
      properties: {
        ...properties,
        prompt: projection === "bare" ? barePrompt : directivePrompt,
      },
    };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
