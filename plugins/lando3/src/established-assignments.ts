import { ConfigTranslateError, LandofileValidationError } from "@lando/sdk/errors";
import {
  EnvironmentAssignment,
  decodeLandofileSourceValue,
  inertLandofilePath,
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
  landofilePolicyPath,
  resolveLayerMergeRule,
} from "@lando/sdk/landofile";
import { decideAuthoredValue } from "@lando/sdk/landofile/execution-sites";
import {
  type LandofileLayer,
  LandofileShape,
  ServiceConfig,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { LANDO3_TRANSLATOR_ID } from "./contract.ts";

const isAssignment = Schema.is(EnvironmentAssignment);
const decodeLabels = Schema.decodeUnknownResult(ServiceConfig.fields.labels);

const invalidAssignmentPath = (
  node: unknown,
  filePath: string,
  path: ValidationIssuePath = [],
): ValidationIssuePath | undefined => {
  const policyPath = landofilePolicyPath(path);
  if (inertLandofilePath(policyPath) || isLandofileReset(node)) return undefined;
  const value = isLandofileOverride(node) ? node.value : node;
  const rule = Array.isArray(value)
    ? resolveLayerMergeRule(LandofileShape, policyPath).descriptor
    : undefined;
  if (Array.isArray(value) && rule?.kind === "assignments") {
    for (const [index, entry] of value.entries()) {
      const entryPath = [...path, index];
      if (typeof entry !== "string") return entryPath;
      // Environment and build args both need a nonempty, nonreserved name followed by '='.
      const valid = rule.syntax === "labels" ? Result.isSuccess(decodeLabels([entry])) : isAssignment(entry);
      if (!valid) return entryPath;
      const decision = decideAuthoredValue(entry, entryPath, { filePath });
      if (decision._tag === "Refused" && decision.refusal.reason === "key-expression") return entryPath;
    }
    return undefined;
  }
  const children = Array.isArray(value) ? value.entries() : isPlainRecord(value) ? Object.entries(value) : [];
  for (const [key, child] of children) {
    const invalid = invalidAssignmentPath(child, filePath, [...path, key]);
    if (invalid !== undefined) return invalid;
  }
  return undefined;
};

export const establishedAssignmentError = (input: {
  readonly layer: LandofileLayer;
  readonly file?: string | undefined;
  readonly fragment: unknown;
}): ConfigTranslateError | undefined => {
  const file = input.file ?? input.layer;
  const path = invalidAssignmentPath(decodeLandofileSourceValue(input.fragment), file);
  if (path === undefined) return undefined;
  const message = `Invalid assignment list key in the established ${input.layer} Landofile layer.`;
  const remediation = "Use a literal, nonreserved assignment name. Only the value may contain an expression.";
  return new ConfigTranslateError({
    translator: LANDO3_TRANSLATOR_ID,
    message,
    remediation,
    cause: new LandofileValidationError({
      file,
      message,
      remediation,
      issues: [
        {
          path,
          message: "Expected a usable literal assignment name.",
          ...(input.file === undefined ? {} : { source: { file, layer: input.layer, path } }),
        },
      ],
    }),
  });
};
