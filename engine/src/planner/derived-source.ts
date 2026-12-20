import { clonedServiceParent } from "@lando/sdk/schema";

const DERIVED_STOP_FIELDS_PROVENANCE_KEY = "derivedStopFields";

export type DerivedStopField = "stop_signal" | "stop_grace_period";

/** Generated companions can inherit their parent's provenance, but are not authored workers. */
export const derivedServiceSource = (
  service: Parameters<typeof clonedServiceParent>[0],
): string | undefined => {
  const source = service.provenance?.derivedFrom;
  return typeof source === "string" && source.length > 0 && clonedServiceParent(service) === undefined
    ? source
    : undefined;
};

/** Provenance entry naming the stop fields a derived worker authored instead of inheriting. */
export const derivedStopFieldsProvenance = (
  fields: ReadonlyArray<DerivedStopField>,
): Readonly<Record<string, unknown>> =>
  fields.length === 0 ? {} : { [DERIVED_STOP_FIELDS_PROVENANCE_KEY]: [...fields] };

/** Whether a derived worker authored this stop field itself. */
export const derivedStopFieldAuthored = (
  service: Parameters<typeof clonedServiceParent>[0],
  field: DerivedStopField,
): boolean => {
  const fields = service.provenance?.[DERIVED_STOP_FIELDS_PROVENANCE_KEY];
  return Array.isArray(fields) && fields.includes(field);
};

/** The service that authored a stop setting: the worker for its own value, otherwise its source. */
export const derivedStopFieldOwner = (
  service: Parameters<typeof clonedServiceParent>[0] & { readonly name: string },
  field: DerivedStopField,
): string => {
  const source = derivedServiceSource(service);
  return source !== undefined && !derivedStopFieldAuthored(service, field) ? source : service.name;
};
