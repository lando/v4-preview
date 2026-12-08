import type { ConfigTranslateSecretReference, RecipeSecretDisposition } from "@lando/sdk/schema";

export const secretReference = (
  disposition: RecipeSecretDisposition,
  storedReference: string | undefined,
): ConfigTranslateSecretReference => {
  if (storedReference === undefined || storedReference.length === 0) {
    throw new RangeError("A stored-secret disposition requires a non-empty reference.");
  }
  return { disposition: disposition.kind, reference: storedReference };
};
