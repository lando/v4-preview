import { clonedServiceParent } from "@lando/sdk/schema";

/** Generated companions can inherit their parent's provenance, but are not authored workers. */
export const derivedServiceSource = (
  service: Parameters<typeof clonedServiceParent>[0],
): string | undefined => {
  const source = service.provenance?.derivedFrom;
  return typeof source === "string" && source.length > 0 && clonedServiceParent(service) === undefined
    ? source
    : undefined;
};
