import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { buildSourcesDeltas } from "./fixtures/x-extension-build-sources.delta.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

// Adds `sources` only to step objects under the `artifact` key of a build block that also declares
// `app`, so the identically shaped build.app steps keep their historical schema.
const withSources = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) return value.map(withSources);
  if (!isJsonObject(value)) return value;
  const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, withSources(child)]));
  const fields = next.properties;
  if (value.type !== "object" || !isJsonObject(fields) || fields.sources !== undefined) return next;
  const delta = buildSourcesDeltas.find(({ witness }) => jsonEquals(fields.run, witness));
  return delta === undefined
    ? next
    : { ...next, properties: { ...fields, sources: structuredClone(delta.field) } };
};

export const evolveHistoricalBuildSources = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const fields = next.properties;
    if (!isJsonObject(fields) || fields.artifact === undefined || fields.app === undefined) return next;
    return { ...next, properties: { ...fields, artifact: withSources(fields.artifact) } };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
