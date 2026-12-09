import { resolve } from "node:path";

import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

// The reviewed projections of `services.<name>.build` before and after one build
// object could carry Compose image-build keys beside the Lando build-script keys,
// frozen per published shape (encoded, authoring, and the directive-capable wire
// form). Nothing here imports the live ServiceConfig, so a later schema change
// leaves the historical artifact unmatched until someone re-reviews this delta.
const captured = wireObject(
  await Bun.file(resolve(import.meta.dirname, "fixtures/x-extension-build-steps.delta.json")).json(),
);

export const buildStepsFamilies: ReadonlyArray<{
  readonly witness: JsonSchema;
  readonly field: JsonSchema;
}> = (() => {
  const families = captured.families;
  if (!Array.isArray(families)) throw new Error("build steps delta must carry a families array");
  return families.map((family) => {
    if (!isJsonObject(family) || !isJsonObject(family.witness) || !isJsonObject(family.field))
      throw new Error("each build steps family must carry a witness and a field");
    return { witness: family.witness, field: family.field };
  });
})();

/** Replace only an exactly reviewed historical build union with its reviewed successor. */
export const evolveHistoricalBuildSteps = (historical: JsonSchema): JsonSchema => {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    const fields = next.properties;
    if (value.type !== "object" || !isJsonObject(fields) || fields.image === undefined) return next;
    const family = buildStepsFamilies.find(({ witness }) => jsonEquals(fields.build, witness));
    return family === undefined
      ? next
      : { ...next, properties: { ...fields, build: structuredClone(family.field) } };
  };
  return normalizeJsonSchema(wireObject(visit(historical)));
};
