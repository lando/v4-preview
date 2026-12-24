import type { LandofileProvenance } from "@lando/landofile/provenance";
import { formatValidationIssuePath } from "@lando/sdk/schema";

/** The variants that would define service `name` but are off, and the sentences that say so. */
export const skippedServiceVariants = (provenance: LandofileProvenance | undefined, name: string) => {
  const skipped = provenance?.skippedServices?.filter(({ source }) => source.path.at(-1) === name);
  if (!skipped?.length) return undefined;
  return {
    sources: skipped.map(({ source }) => source),
    text: skipped
      .map(
        ({ source, when }) =>
          `${formatValidationIssuePath(source.path.slice(0, 2))}, which defines it, is off (when: ${when}).`,
      )
      .join(" "),
  };
};
