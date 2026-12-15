import { evaluateTemplateEither, parseLandofileValueEither } from "@lando/sdk/expressions";
import { scalarKindsAt } from "@lando/sdk/landofile/execution-sites";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";

export const hostEnvMember = (key: string): string | undefined => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/u.test(key)) return undefined;
  const template = `{{ env.${key} }}`;
  const parsed = parseLandofileValueEither(template, { filePath: "<landofile>" });
  // The evaluator also forbids some syntactically valid members (e.g. constructor).
  return Result.isSuccess(parsed) &&
    Result.isSuccess(evaluateTemplateEither(parsed.success, { env: { [key]: "" } }))
    ? template
    : undefined;
};

export const bareShellParameterName = (value: string): string | undefined =>
  /^\$([A-Za-z_][A-Za-z0-9_]*)$/u.exec(value)?.[1];

export const bareShellParameterSuggestion = (
  value: unknown,
  path: ValidationIssuePath,
): string | undefined => {
  const name = typeof value === "string" ? bareShellParameterName(value) : undefined;
  if (name === undefined) return undefined;
  const host = hostEnvMember(name);
  if (host === undefined) return undefined;
  const kinds = scalarKindsAt(path);
  const expression = kinds.has("boolean")
    ? `{{ boolean(env.${name}) }}`
    : kinds.has("number")
      ? `{{ number(env.${name}) }}`
      : kinds.has("string")
        ? host
        : undefined;
  return expression === undefined
    ? undefined
    : `Lando reads ${value} as literal text. Write ${expression} to read the host value.`;
};
