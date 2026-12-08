import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import capture from "./fixtures/x-extension-schedule-overlap.delta.json";
import { wireObject } from "./x-extension-wire-proof.ts";

const parsed = wireObject(capture);
const rawDeltas = parsed.deltas;
if (!Array.isArray(rawDeltas)) throw new TypeError("schedule overlap deltas must be an array");

export const scheduleOverlapDeltas = rawDeltas.map((entry) => {
  const row = wireObject(entry);
  return {
    mode: row.mode,
    run: wireObject(row.run),
    overlap: wireObject(row.overlap),
    witness: wireObject(row.witness),
  };
});

/** Replay the reviewed non-empty run and optional overlap on an unchanged historical schedule job. */
export const evolveHistoricalScheduleOverlap = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const fields = next.properties;
    if (next.type !== "object" || next.additionalProperties !== false || !isJsonObject(fields)) return next;
    // The whole job is the witness: bare and authoring share one historical run projection.
    const delta = scheduleOverlapDeltas.find(({ witness }) => jsonEquals(fields, witness));
    return delta === undefined
      ? next
      : {
          ...next,
          properties: { ...fields, run: structuredClone(delta.run), overlap: structuredClone(delta.overlap) },
        };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
