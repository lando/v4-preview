import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { environmentNameDelta } from "./fixtures/x-extension-environment-name.delta.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

/** Replay the reviewed `=` refusal onto exact historical environment maps; a near miss stays unchanged. */
export const evolveHistoricalEnvironmentName = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    if (
      next.type !== "object" ||
      next.additionalProperties !== false ||
      !isJsonObject(next.patternProperties) ||
      !jsonEquals(Object.keys(next.patternProperties), environmentNameDelta.names) ||
      !jsonEquals(next.allOf, environmentNameDelta.before)
    )
      return next;
    return { ...next, allOf: structuredClone(environmentNameDelta.after) };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
