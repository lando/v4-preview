import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { eventEphemeralDeltas } from "./fixtures/x-extension-event-ephemeral.delta.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

/** Adds `ephemeral` to each historical event step that runs a command: the variants with `user`. */
export const evolveHistoricalEventEphemeral = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const fields = next.properties;
    if (
      value.type !== "object" ||
      !isJsonObject(fields) ||
      fields.cmd === undefined ||
      fields.task === undefined ||
      fields.command === undefined ||
      fields.defer === undefined ||
      fields.for === undefined ||
      fields.ephemeral !== undefined
    )
      return next;
    const delta = eventEphemeralDeltas.find(({ witness }) => jsonEquals(fields.user, witness));
    return delta === undefined
      ? next
      : { ...next, properties: { ...fields, ephemeral: structuredClone(delta.field) } };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
