import { getAtPath } from "@lando/engine/config-write/dot-path";
import { type ConfigReader, SelectionReader } from "@lando/engine/config-write/selector";
import { collectSecretEnvValues, collectSecretStructuralValues } from "@lando/redaction/service";
import {
  type StructuralRedactionNode,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { decodeLandofileSourceValue, encodeLandofileSourceValue } from "@lando/sdk/landofile";
import {
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseConfigSelector,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { isSecretFieldName, isSecretStructuralName, isTokenCountField } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context.ts";
import { resolveSecretsRedactor } from "./secrets-redactor.ts";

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
    const isSecret = isSecretStructuralName(key) && !isTokenCountField(key, value);
    tokens.push(...collectConfigValues(value, [...path, key], sensitive || isSecret));
  }
  return tokens;
};

export const configRedactionTokens = (result: unknown): readonly string[] => {
  if (typeof result !== "object" || result === null) return [];
  if ("redactionTokens" in result && Array.isArray(result.redactionTokens))
    return result.redactionTokens.filter((token): token is string => typeof token === "string");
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
        path?.some(
          (part, index) =>
            typeof part === "string" &&
            isSecretStructuralName(part) &&
            !(index === path.length - 1 && "value" in result && isTokenCountField(part, result.value)),
        ),
      ),
    ),
  ];
};

type RedactText = (text: string) => string;

/** The output boundary masks text, but a number reaches it without its name, so a registered count is masked here. */
const countsOnly =
  (redact: RedactText): RedactText =>
  (text) =>
    /^\d+(?:\.\d+)?$/u.test(text) ? redact(text) : text;

/**
 * Applies the secret-named-field rule to a whole document; the output boundary masks secrets inside text. Without a
 * `policy` the document is authored data, whose native merge directives masking sees in their encoded form.
 */
const maskDocument = (
  document: unknown,
  policy: StructuralRedactionNode | undefined,
  redact: RedactText,
): unknown => {
  const mask = (value: unknown, node: StructuralRedactionNode) =>
    redactValueWithPolicy({ redactString: countsOnly(redact) }, node, value);
  return policy === undefined
    ? decodeLandofileSourceValue(
        mask(encodeLandofileSourceValue(document), structuralRedaction(Schema.Unknown)),
      )
    : mask(document, policy);
};

/**
 * Reads the value at a path from the masked document, so it is what the whole-document view shows there. A value
 * below a field that is masked whole reads as that mask, and a value the original lacks stays missing.
 */
export const readMasked =
  (redact: RedactText): ConfigReader =>
  (document, path, policy) => {
    if (getAtPath(document, path) === undefined) return undefined;
    let node = maskDocument(document, policy, redact);
    for (const segment of path) {
      if (typeof node !== "object" || node === null) return node;
      node = getAtPath(node, [segment]);
    }
    return node;
  };

/** The redactor of the running command, with every value registered while it runs. */
export const invocationRedactor = Effect.gen(function* () {
  return yield* resolveSecretsRedactor({ hostEnv: (yield* CliInvocation).env });
});

/**
 * Runs a config command with {@link readMasked}, so no output format sees the unmasked value. The redaction tokens
 * still come from the unmasked value, so the output boundary masks other copies of it.
 */
export const withMaskedSelection = Effect.fnUntraced(function* <A extends object, E, R>(
  command: Effect.Effect<A, E, R>,
) {
  const { redact } = yield* invocationRedactor;
  let selected: { readonly key: string; readonly value: unknown } | undefined;
  const read: ConfigReader = (document, path, policy) => {
    selected = { key: formatValidationIssuePath(path), value: getAtPath(document, path) };
    return readMasked(redact)(document, path, policy);
  };
  return yield* command.pipe(
    Effect.provideService(SelectionReader, read),
    Effect.map((result) =>
      selected === undefined
        ? result
        : { ...result, redactionTokens: configRedactionTokens({ ...result, ...selected }) },
    ),
  );
});

/** Masks a value that has a name but no document. */
export const maskNamedField = <A>(name: string, value: A, redact: RedactText): A =>
  readMasked(redact)({ [name]: value }, [name]) as A;

/**
 * For a host that renders a library result, which holds the selected value but not its document. A secret name
 * anywhere on the path masks the value, so this can hide a reference the CLI would show.
 */
export const maskSelectionByName = <A extends object>(result: A, redact: RedactText): A => {
  const path = "key" in result ? result.key : "path" in result ? result.path : undefined;
  const segments = (typeof path === "string" ? parseConfigSelector(path) : undefined) ?? [];
  const index = segments.findIndex((segment) => segment._tag === "Key" && isSecretFieldName(segment.key));
  const named = segments[index];
  if (named?._tag !== "Key") return result;
  // A number directly under `tokens` is a count, but one deeper inside it is not.
  const isBelow = index < segments.length - 1;
  const mask = (value: unknown): unknown =>
    isBelow
      ? readMasked(redact)({ [named.key]: [value] }, [named.key, 0])
      : maskNamedField(named.key, value, redact);
  const entries = Object.entries(result).map(([field, value]) => {
    if (field !== "value" && field !== "layers") return [field, value];
    if (!("source" in result && result.source === "raw" && Array.isArray(value))) return [field, mask(value)];
    const layers = value.map((layer) =>
      layer.document === undefined ? layer : { ...layer, document: mask(layer.document) },
    );
    return [field, layers];
  });
  return Object.fromEntries(entries);
};
