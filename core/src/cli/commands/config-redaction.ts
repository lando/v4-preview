import { collectSecretEnvValues, collectSecretStructuralValues } from "@lando/redaction/service";
import {
  type StructuralRedactionNode,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  type ConfigSelectorSegment,
  type ValidationIssuePath,
  parseConfigSelector,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { isSecretStructuralName, isWholeReference } from "@lando/sdk/secrets";
import { Schema } from "effect";

const collectConfigValues = (
  result: unknown,
  path: ValidationIssuePath = [],
  sensitive = false,
): string[] => {
  if (typeof result === "string") {
    const [root, second, third] = path;
    if (root === "tracing" && second === "otlp" && third === "headers") return [result];
    if (isWholeReference(result)) return [];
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
        path?.some((part) => typeof part === "string" && isSecretStructuralName(part)),
      ),
    ),
  ];
};

/** The published reference shapes a path can select into. Their tag is what tells the schema they hold no secret. */
const referenceTags: Readonly<Record<string, string>> = { reference: "SecretRef", parts: "BoundText" };

/**
 * The key a segment selects in a map; `undefined` selects a list entry. A bare integer (`list.0`) reads as a list
 * index because the result does not say what it met. In a map whose own name is secret, that keeps a boolean or
 * `null` the document view masks; text and numbers are masked under either reading.
 */
const mapKeyOf = (segment: ConfigSelectorSegment): string | undefined =>
  segment._tag !== "Key" || (segment.bare && /^(0|[1-9]\d*)$/u.test(segment.key)) ? undefined : segment.key;

/** One entry stands for any index: every list in the config schemas masks all of its entries by the same type. */
const containerOf = (segment: ConfigSelectorSegment, child: unknown): unknown => {
  const key = mapKeyOf(segment);
  if (key === undefined) return [child];
  const tag = Object.hasOwn(referenceTags, key) ? referenceTags[key] : undefined;
  return { ...(tag === undefined ? {} : { _tag: tag }), [key]: child };
};

/**
 * A result that carries a value beside its key path hides the secret-named field the boundary masks by, so this
 * applies that one rule to the value where its document holds it. `policy` describes the whole document. The
 * boundary still masks secrets inside text. A value below a field the document view masks whole is masked whole.
 */
export const maskNamedValue = <A>(
  path: string,
  value: A,
  policy: StructuralRedactionNode = structuralRedaction(Schema.Unknown),
): A => {
  const segments = parseConfigSelector(path);
  if (segments === undefined) return value;
  let masked: unknown = redactValueWithPolicy(
    { redactString: (text) => text },
    policy,
    segments.reduceRight((child: unknown, segment) => containerOf(segment, child), value),
  );
  for (const segment of segments) {
    if (typeof masked !== "object" || masked === null) return masked as A;
    masked = Reflect.get(masked, mapKeyOf(segment) ?? 0);
  }
  return masked as A;
};

/**
 * Masks the value a command result selects by `key` or `path`, once, before any output format sees it. The
 * redaction tokens are read first, so the boundary still masks other copies of the value.
 */
export const maskSelectedValue = <A extends object>(result: A, policy?: StructuralRedactionNode): A => {
  const path =
    "key" in result && typeof result.key === "string"
      ? result.key
      : "path" in result && typeof result.path === "string"
        ? result.path
        : undefined;
  if (path === undefined) return result;
  const layers = (entries: ReadonlyArray<unknown>) =>
    entries.map((entry) =>
      isPlainRecord(entry) && Object.hasOwn(entry, "document")
        ? { ...entry, document: maskNamedValue(path, entry.document, policy) }
        : entry,
    );
  const raw = "source" in result && result.source === "raw";
  return {
    ...result,
    ...("value" in result && result.value !== undefined
      ? {
          value:
            raw && Array.isArray(result.value)
              ? layers(result.value)
              : maskNamedValue(path, result.value, policy),
        }
      : {}),
    ...("layers" in result && Array.isArray(result.layers) ? { layers: layers(result.layers) } : {}),
    redactionTokens: configRedactionTokens(result),
  };
};
