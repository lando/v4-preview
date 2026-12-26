import { LANDOFILE_MERGE_DIRECTIVE, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import { Predicate, Schema } from "effect";

export const ACQUISITION_KEYS = ["includes", "lando"] as const;

const AcquisitionShape = Schema.Struct({
  includes: LandofileShape.schema.fields.includes,
  // The range itself is checked once expressions are resolved.
  lando: Schema.optionalKey(Schema.String.annotate({ expected: 'a quoted version range such as "^4"' })),
});
const strict = { onExcessProperty: "error", errors: "all" } as const;
export const decodeIncludeAcquisition = Schema.decodeUnknownResult(AcquisitionShape, strict);

/** The part of a document that decides what it includes, as authored. */
export const acquisitionProjection = (overlay: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    ACQUISITION_KEYS.flatMap((key) => (Object.hasOwn(overlay, key) ? [[key, overlay[key]]] : [])),
  );

const containsDirective = (value: unknown): boolean => {
  if (Predicate.hasProperty(value, LANDOFILE_MERGE_DIRECTIVE)) return true;
  if (Array.isArray(value)) return value.some(containsDirective);
  if (!isPlainRecord(value)) return false;
  return Object.values(value).some(containsDirective);
};

/**
 * Project a document to the include-acquisition surface.
 *
 * The projection is a value transform only: callers keep the source document's
 * provenance, because authored paths survive the projection.
 */
export const includeAcquisitionView = (overlay: Record<string, unknown>) => {
  const projection = acquisitionProjection(overlay);
  return Schema.decodeUnknownSync(AcquisitionShape)(
    containsDirective(projection) ? mergeLandofiles([projection]) : projection,
    strict,
  );
};
