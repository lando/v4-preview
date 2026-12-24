import {
  collectSecretEnvValues,
  collectSecretStructuralValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { type ValidationIssuePath, parseValidationIssuePath } from "@lando/sdk/schema";
import { isSecretStructuralName } from "@lando/sdk/secrets";
import { Schema } from "effect";

const collectConfigValues = (
  result: unknown,
  path: ValidationIssuePath = [],
  sensitive = false,
): string[] => {
  if (typeof result === "string") {
    const [root, second, third] = path;
    if (root === "tracing" && second === "otlp" && third === "headers") return [result];
    if (root === "serviceDefaults" && (second === "environment" || second === "labels"))
      return collectSecretEnvValues({ [String(third ?? "")]: result });
    const name = sensitive ? "password" : String(path.at(-1) ?? "");
    return collectSecretStructuralValues({ [name]: result });
  }
  if (typeof result !== "object" || result === null) return [];
  const tokens: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    tokens.push(...collectConfigValues(value, [...path, key], sensitive || isSecretStructuralName(key)));
  }
  return tokens;
};

export const configRedactionTokens = (result: unknown): readonly string[] => {
  if (typeof result !== "object" || result === null) return [];
  const path =
    "key" in result && typeof result.key === "string" ? parseValidationIssuePath(result.key) : undefined;
  const paths = [path];
  if ("affectedPaths" in result && Array.isArray(result.affectedPaths))
    for (const selector of result.affectedPaths)
      if (typeof selector === "string" && selector !== ("key" in result ? result.key : undefined))
        paths.push(parseValidationIssuePath(selector));
  return [
    ...collectConfigValues("config" in result ? result.config : undefined),
    ...collectConfigValues("raw" in result ? result.raw : undefined),
    ...paths.flatMap((path) =>
      collectConfigValues(
        "value" in result ? result.value : undefined,
        path,
        path?.some((part) => typeof part === "string" && isSecretStructuralName(part)),
      ),
    ),
  ];
};

/**
 * A result that carries a value beside its key path hides the secret-named field the boundary masks by, so the
 * path applies that rule here. Any other value is returned unmasked.
 */
export const maskNamedValue = <A>(path: string, value: A): A => {
  const name = parseValidationIssuePath(path)?.find(
    (part) => typeof part === "string" && isSecretStructuralName(part),
  );
  if (name === undefined) return value;
  const field = String(name);
  const masked = redactValueWithPolicy(
    createStandaloneRedactor("secrets"),
    structuralRedaction(Schema.Unknown),
    { [field]: value },
  ) as Record<string, A>;
  return masked[field] as A;
};
