import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import capture from "./fixtures/x-extension-when-stopped.delta.json";
import { schemaDigest } from "./x-extension-schema-parity-edit.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

export const whenStoppedDeltas = capture.deltas;

/** Replay only the reviewed optional field on closed historical tasks and steps. */
export const evolveHistoricalWhenStopped = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const fields = value.properties;
    const delta =
      value.type === "object" &&
      value.additionalProperties === false &&
      isJsonObject(fields) &&
      "cmd" in fields &&
      "service" in fields &&
      "dir" in fields &&
      !("whenStopped" in fields)
        ? whenStoppedDeltas.find(({ witnessSha256 }) => witnessSha256 === schemaDigest(value))
        : undefined;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    return delta === undefined
      ? next
      : {
          ...next,
          properties: {
            ...wireObject(next.properties),
            whenStopped: structuredClone(wireObject(delta.whenStopped)),
          },
        };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
