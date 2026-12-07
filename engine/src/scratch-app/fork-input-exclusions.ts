import { dirname, relative, resolve, sep } from "node:path";
import { classify } from "@lando/landofile/include-source";
import { isPathWithin } from "@lando/paths";
import {
  LandofileExpressionEvalError,
  LandofileIncludeError,
  LandofileLoadError,
  LandofileParseError,
  ScratchAppError,
  isErrnoCode,
} from "@lando/sdk/errors";
import { type ForkExcludeRule, describeForkExclude } from "./fork-policy.ts";

const missingForkInput = (failure: unknown, copiedRoot: string) => {
  if (
    failure instanceof LandofileIncludeError &&
    failure.kind === "fetch-failed" &&
    failure.file !== undefined &&
    isPathWithin(copiedRoot, failure.file) &&
    classify(failure.source) === "local"
  )
    return {
      target: resolve(dirname(failure.file), failure.source),
      label: `Include ${JSON.stringify(failure.source)}`,
    };
  if (failure instanceof LandofileParseError && failure.cause instanceof LandofileExpressionEvalError) {
    const io = failure.cause.cause;
    if (
      typeof io === "object" &&
      io !== null &&
      "path" in io &&
      typeof io.path === "string" &&
      isErrnoCode(io, "ENOENT")
    ) {
      return { target: io.path, label: "Required Landofile input" };
    }
  }
};

export const explainExcludedForkInputs = (
  error: ScratchAppError,
  copiedRoot: string,
  findRule: (path: string) => ForkExcludeRule | undefined,
): ScratchAppError => {
  const cause = error.cause;
  const failures = cause instanceof LandofileLoadError ? cause.failures : [cause];
  const explanations = failures.flatMap((failure) => {
    const input = missingForkInput(failure, copiedRoot);
    if (input === undefined || !isPathWithin(copiedRoot, input.target)) return [];
    const rule = findRule(relative(copiedRoot, input.target).split(sep).join("/"));
    return rule === undefined ? [] : [`${input.label} matches ${describeForkExclude(rule)}.`];
  });
  return explanations.length === 0
    ? error
    : new ScratchAppError({
        operation: error.operation,
        message: [error.message, ...explanations].join(" "),
        remediation: "Remove or narrow the exclusion, or change the Landofile reference, then retry.",
        cause,
      });
};
