import { getAtPath } from "@lando/engine/config-write/dot-path";
import { type ConfigMasking, type ConfigReader, SelectionReader } from "@lando/engine/config-write/selector";
import { configMasking } from "@lando/engine/operations/config";
import { collectAuthoredRedactionTokens } from "@lando/engine/services/app-plan-redaction";
import { collectSecretEnvValues, collectSecretStructuralValues } from "@lando/redaction/service";
import { maskedSelections, redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { decodeLandofileSourceValue, encodeLandofileSourceValue } from "@lando/sdk/landofile";
import { type ValidationIssuePath, parseConfigSelector, parseValidationIssuePath } from "@lando/sdk/schema";
import {
  isSecretFieldName,
  isSecretStructuralName,
  isTokenCountField,
  isWholeReference,
} from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import type { LandoCommandSpec } from "../spec/command-spec";

/** `shown` is the masked copy: text it keeps under a secret name is a definition, which holds no secret. */
const collectConfigValues = (
  result: unknown,
  path: ValidationIssuePath = [],
  sensitive = false,
  shown?: unknown,
): string[] => {
  const [root, second, third] = path;
  const isText = typeof result === "string";
  // A number in a variable map is text written without quotes.
  if (
    (isText || typeof result === "number") &&
    root === "serviceDefaults" &&
    (second === "environment" || second === "labels")
  )
    return isWholeReference(String(result))
      ? []
      : collectSecretEnvValues({ [String(third ?? "")]: String(result) });
  if (isText) {
    if (root === "tracing" && second === "otlp" && third === "headers") return [result];
    if (isWholeReference(result) || shown === result) return [];
    const name = sensitive ? "password" : String(path.at(-1) ?? "");
    return collectSecretStructuralValues({ [name]: result });
  }
  if (typeof result !== "object" || result === null) return [];
  const tokens: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    const kept = typeof shown === "object" && shown !== null ? Reflect.get(shown, key) : undefined;
    const isSecret = isSecretStructuralName(key) && !isTokenCountField(key, value);
    tokens.push(...collectConfigValues(value, [...path, key], sensitive || isSecret, kept));
  }
  return tokens;
};

/** Applies the secret-named-field rule to a whole document; the output boundary masks secrets inside text. */
const maskDocument = (
  document: unknown,
  { policy = structuralRedaction(Schema.Unknown), native = false }: ConfigMasking = {},
): unknown => {
  const mask = (value: unknown) => redactValueWithPolicy({ redactString: (text) => text }, policy, value);
  return native ? decodeLandofileSourceValue(mask(encodeLandofileSourceValue(document))) : mask(document);
};

const collectDocument = (config: unknown) =>
  collectConfigValues(config, [], false, maskDocument(config, configMasking));

const attachedTokens = (result: unknown): readonly string[] | undefined =>
  typeof result === "object" &&
  result !== null &&
  "redactionTokens" in result &&
  Array.isArray(result.redactionTokens)
    ? result.redactionTokens.filter((token): token is string => typeof token === "string")
    : undefined;

const eventCommandTokens = (result: unknown): readonly string[] =>
  typeof result === "object" &&
  result !== null &&
  "eventCommandRedactionTokens" in result &&
  Array.isArray(result.eventCommandRedactionTokens)
    ? result.eventCommandRedactionTokens.filter((token): token is string => typeof token === "string")
    : [];

export const configRedactionTokens = (result: unknown): readonly string[] => {
  // Attached tokens are the complete set a masked selection collected from the whole document;
  // walking the already-masked value again would register the definitions and counts it kept.
  // Event-command tokens are a partial set the operation carries beside them, so they always
  // join, and a result with no attached set still walks its document or selected value.
  const attached = attachedTokens(result);
  const event = eventCommandTokens(result);
  if (attached !== undefined) return [...new Set([...attached, ...event])];
  if (typeof result !== "object" || result === null) return event;
  const path =
    "key" in result && typeof result.key === "string" ? parseValidationIssuePath(result.key) : undefined;
  const paths = [path];
  if ("affectedPaths" in result && Array.isArray(result.affectedPaths))
    for (const selector of result.affectedPaths)
      if (typeof selector === "string" && selector !== ("key" in result ? result.key : undefined))
        paths.push(parseValidationIssuePath(selector));
  return [
    ...event,
    ...collectDocument("config" in result ? result.config : undefined),
    ...collectDocument("raw" in result ? result.raw : undefined),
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

/**
 * Reads the value at a path from the masked document, so it is what the whole-document view shows there. A value
 * below a field that is masked whole reads as that mask, and a value the original lacks stays missing.
 */
export const readMasked: ConfigReader = (document, path, masking) => {
  if (getAtPath(document, path) === undefined) return undefined;
  let node = maskDocument(document, masking);
  for (const segment of path) {
    if (typeof node !== "object" || node === null) return node;
    node = getAtPath(node, [segment]);
  }
  return node;
};

/**
 * Runs a config command with {@link readMasked}, so no output format sees the unmasked value. The output boundary
 * masks other copies of any secret in the document the value came from, as the views of that document do.
 */
const maskSelection = <A, E, R>(command: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let tokens: readonly string[] | undefined;
    const read: ConfigReader = (document, path, masking) => {
      if (masking?.native === true) tokens = collectAuthoredRedactionTokens(document, undefined).substring;
      // Loading any other document registered its secrets with the redaction service.
      else tokens = masking === configMasking ? collectDocument(document) : [];
      return readMasked(document, path, masking);
    };
    return command.pipe(
      Effect.provideService(SelectionReader, read),
      Effect.map((result) =>
        tokens === undefined
          ? result
          : { ...result, redactionTokens: [...(attachedTokens(result) ?? []), ...tokens] },
      ),
    );
  });

/**
 * Masks the values a config command selects and says so in its result schema. Doing both here means a command that
 * skips this keeps the schema's own rule, which masks by name.
 */
export const withMaskedSelection = <A, E = unknown, R = unknown>(
  spec: LandoCommandSpec<A, E, R>,
): LandoCommandSpec<A, E, R> => ({
  ...spec,
  resultSchema: spec.resultSchema.annotate(maskedSelections),
  run: (input) => maskSelection(spec.run(input)),
});

/** Masks a value that has a name but no document. */
export const maskNamedField = <A>(name: string, value: A): A => readMasked({ [name]: value }, [name]) as A;

/**
 * For a host that renders a library result, which holds the selected value but not its document. A secret name
 * anywhere on the path or inside the value masks what it names, so this can hide a definition the CLI would show.
 */
export const maskSelectionByName = <A extends object>(result: A): A => {
  const path = "key" in result ? result.key : "path" in result ? result.path : undefined;
  if (typeof path !== "string") return result;
  const segments = parseConfigSelector(path) ?? [];
  const index = segments.findIndex((segment) => segment._tag === "Key" && isSecretFieldName(segment.key));
  const named = segments[index];
  const name = named?._tag === "Key" ? named.key : "value";
  // A number directly under `tokens` is a count, but one deeper inside it is not.
  const isBelow = named !== undefined && index < segments.length - 1;
  const mask = (value: unknown): unknown =>
    isBelow ? readMasked({ [name]: [value] }, [name, 0]) : maskNamedField(name, value);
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
