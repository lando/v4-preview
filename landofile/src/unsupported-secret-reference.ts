import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type UnsupportedSecretReferenceInput,
  unsupportedSecretReference,
} from "@lando/sdk/landofile/execution-sites";
import { ConfigLintRule, type LandofileLayer, type ValidationIssuePath } from "@lando/sdk/schema";

export const unsupportedSecretReferenceError = (
  input: Omit<UnsupportedSecretReferenceInput, "path"> & {
    readonly source: {
      readonly file: string;
      readonly layer: LandofileLayer;
      readonly path: ValidationIssuePath;
    };
  },
): LandofileValidationError => {
  const { source, ...advice } = input;
  const diagnostic = unsupportedSecretReference({ ...advice, path: source.path });
  return new LandofileValidationError({
    file: source.file,
    message: diagnostic.message,
    remediation: diagnostic.suggestion,
    issues: [{ ...diagnostic, path: source.path, rule: ConfigLintRule.UnsupportedSecretReference, source }],
  });
};
