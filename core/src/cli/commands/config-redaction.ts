import { getAtPath } from "@lando/engine/config-write/dot-path";
import { type ConfigMasking, type ConfigReader, SelectionReader } from "@lando/engine/config-write/selector";
import { configMasking } from "@lando/engine/operations/config";
import { collectAuthoredRedactionTokens } from "@lando/engine/services/app-plan-redaction";
import { collectSecretEnvValues, collectSecretStructuralValues } from "@lando/redaction/service";
import { maskedSelections, redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { decodeLandofileSourceValue, encodeLandofileSourceValue } from "@lando/sdk/landofile";
import {
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseConfigSelector,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { isSecretFieldName, isSecretStructuralName, isWholeReference } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import type { LandoCommandSpec } from "../spec/command-spec";

/** `shown` is the masked copy: text it keeps under a secret name is a definition, which holds no secret. */
const collectConfigValues = (
  result: unknown,
  path: ValidationIssuePath = [],
  sensitive = false,
  shown?: unknown,
): string[] => {
  if (typeof result === "string") {
    const [root, second, third] = path;
    if (root === "tracing" && second === "otlp" && third === "headers") return [result];
    if (isWholeReference(result)) return [];
    if (root === "serviceDefaults" && (second === "environment" || second === "labels"))
      return collectSecretEnvValues({ [String(third ?? "")]: result });
    if (shown === result) return [];
    const name = sensitive ? "password" : String(path.at(-1) ?? "");
    return collectSecretStructuralValues({ [name]: result });
  }
  if (typeof result !== "object" || result === null) return [];
  const tokens: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    const kept = typeof shown === "object" && shown !== null ? Reflect.get(shown, key) : undefined;
    tokens.push(
      ...collectConfigValues(value, [...path, key], sensitive || isSecretStructuralName(key), kept),
    );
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

export const configRedactionTokens = (result: unknown, shown?: unknown): readonly string[] => {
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
    ...collectDocument("config" in result ? result.config : undefined),
    ...collectDocument("raw" in result ? result.raw : undefined),
    ...paths.flatMap((path) =>
      collectConfigValues(
        "value" in result ? result.value : undefined,
        path,
        path?.some((part) => typeof part === "string" && isSecretStructuralName(part)),
        shown,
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
 * Runs a config command with {@link readMasked}, so no output format sees the unmasked value. The redaction tokens
 * still come from the unmasked value, so the output boundary masks other copies of it. A Landofile adds the tokens of
 * the whole document, as its views do: a variable list or a name like `MYSQL_PASS` is secret only to them.
 */
const maskSelection = <A, E, R>(command: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let selected: { readonly key: string; readonly value: unknown; readonly shown: unknown } | undefined;
    let authored: readonly string[] = [];
    const read: ConfigReader = (document, path, masking) => {
      const shown = readMasked(document, path, masking);
      selected = { key: formatValidationIssuePath(path), value: getAtPath(document, path), shown };
      if (masking?.native === true) authored = collectAuthoredRedactionTokens(document, undefined).substring;
      return shown;
    };
    return command.pipe(
      Effect.provideService(SelectionReader, read),
      Effect.map((result) => {
        if (selected === undefined) return result;
        const { shown, ...original } = selected;
        const tokens = configRedactionTokens({ ...result, ...original }, shown);
        return { ...result, redactionTokens: [...tokens, ...authored] };
      }),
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
  const name =
    parseConfigSelector(path)
      ?.flatMap((segment) => (segment._tag === "Key" ? [segment.key] : []))
      .find(isSecretFieldName) ?? "value";
  const entries = Object.entries(result).map(([field, value]) => {
    if (field !== "value" && field !== "layers") return [field, value];
    if (!("source" in result && result.source === "raw" && Array.isArray(value)))
      return [field, maskNamedField(name, value)];
    const layers = value.map((layer) =>
      layer.document === undefined ? layer : { ...layer, document: maskNamedField(name, layer.document) },
    );
    return [field, layers];
  });
  return Object.fromEntries(entries);
};
