import { type ServiceConfig, clonedServiceParent } from "@lando/sdk/schema";

const DERIVED_STOP_FIELDS_PROVENANCE_KEY = "derivedStopFields";
const DERIVED_STOP_FIELDS = ["stop_signal", "stop_grace_period"] as const;

type DerivedStopField = (typeof DERIVED_STOP_FIELDS)[number];

/** Generated companions can inherit their parent's provenance, but are not authored workers. */
export const derivedServiceSource = (
  service: Parameters<typeof clonedServiceParent>[0],
): string | undefined => {
  const source = service.provenance?.derivedFrom;
  return typeof source === "string" && source.length > 0 && clonedServiceParent(service) === undefined
    ? source
    : undefined;
};

export const derivedStopFieldsProvenance = (
  config: Pick<ServiceConfig, DerivedStopField>,
): Readonly<Record<string, unknown>> => {
  const fields = DERIVED_STOP_FIELDS.filter((field) => config[field] !== undefined);
  return fields.length === 0 ? {} : { [DERIVED_STOP_FIELDS_PROVENANCE_KEY]: fields };
};

export const derivedStopFieldAuthored = (
  service: Parameters<typeof clonedServiceParent>[0],
  field: DerivedStopField,
): boolean => {
  const fields = service.provenance?.[DERIVED_STOP_FIELDS_PROVENANCE_KEY];
  return Array.isArray(fields) && fields.includes(field);
};

export const derivedStopFieldOwner = (
  service: Parameters<typeof clonedServiceParent>[0] & { readonly name: string },
  field: DerivedStopField,
): string => {
  const source = derivedServiceSource(service);
  return source !== undefined && !derivedStopFieldAuthored(service, field) ? source : service.name;
};
