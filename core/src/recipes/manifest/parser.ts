import { RecipeManifestParseError } from "@lando/sdk/errors";
import {
  PLAIN_YAML_POLICY,
  type YamlNode,
  type YamlPosition,
  type YamlProblem,
  YamlReadError,
  plainYamlScalarProblem,
  readYamlDocument,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";
import { Effect } from "effect";

export interface RecipeYamlParseOptions {
  readonly source: string;
  readonly content: string;
}

const failure = (options: RecipeYamlParseOptions, problem: YamlProblem): RecipeManifestParseError => {
  const error = (message: string, at?: Partial<YamlPosition>, remediation?: string) =>
    new RecipeManifestParseError({
      source: options.source,
      message,
      line: at?.line,
      column: at?.column,
      remediation:
        remediation ??
        `Correct the YAML syntax in ${options.source}${at?.line === undefined ? "" : ` at line ${at.line}`}.`,
    });
  if (problem.code === "size")
    return error(
      `recipe.yml exceeds the maximum input size: ${problem.bytes} bytes > ${problem.limit} bytes`,
      undefined,
      "Split the document or raise the configured maximum input size.",
    );
  const { at } = problem;
  switch (problem.code) {
    case "line-break":
      return error(
        `Unsupported line break character ${problem.character} at line ${at.line}, column ${at.column}`,
        at,
        "Save the file with LF or CRLF line endings.",
      );
    case "depth":
      return error(
        `recipe.yml nesting depth exceeds the maximum depth of ${problem.limit} at line ${at.line}`,
        { line: at.line },
        "Reduce block and flow nesting or raise the configured maximum depth.",
      );
    case "tab":
      return error(
        `Tabs are not allowed in YAML indentation at line ${at.line}, column ${at.column}`,
        at,
        "Indent with spaces.",
      );
    case "line":
      return error(`Malformed YAML at line ${at.line}`, at);
    case "indentation":
      return error(`Malformed YAML indentation at line ${at.line}`, at);
    case "colon-space":
      return error(
        "Add a space after ':' in a YAML mapping.",
        at,
        "Separate the mapping key from its value with a space.",
      );
    case "empty-item":
      return error(
        `A list item needs its value on the - line at line ${at.line}`,
        at,
        "Write the item's first key or its value after the -.",
      );
    case "block-scalar":
      return error(
        "Block scalar indentation indicators are not supported.",
        at,
        "Remove the indentation digit from the block scalar header.",
      );
    case "nested-sequence": {
      const indicator = plainYamlScalarProblem("-", "block");
      if (!indicator) throw new TypeError("Expected a YAML indicator diagnostic");
      return error(indicator.message, at, indicator.remediation);
    }
    case "flow":
      return error(`Malformed YAML flow ${problem.opener === "{" ? "mapping" : "array"}`, at);
    case "flow-mapping":
      return error(
        `Inline objects are not supported in recipe.yml at line ${at.line}.`,
        at,
        "Write an indented block mapping instead.",
      );
    case "duplicate-key":
      return error(
        `Duplicate key ${JSON.stringify(problem.key)} at line ${at.line}, column ${at.column} (first declared at line ${problem.first.line}, column ${problem.first.column}).`,
        at,
        "Keep one entry for the key, combining its settings if needed.",
      );
    case "scalar":
      return error(problem.message, at, problem.remediation);
    case "quoted":
      return error(
        "Malformed quoted YAML value.",
        at,
        "Write one complete quoted scalar with matching delimiters.",
      );
    case "anchor":
      return problem.form === "second"
        ? error("A YAML value can have only one anchor.", at, "Remove the extra anchor.")
        : error("Duplicate YAML anchor.", at, "Give each anchor a unique name.");
    case "alias":
      return error(
        problem.form === "unknown" ? "Unknown YAML alias." : "Recursive YAML alias.",
        at,
        "Define the anchor before use and avoid recursive aliases.",
      );
    case "alias-limit":
      return error("YAML alias expansion limit exceeded.", at, "Reduce repeated or nested aliases.");
    case "merge":
      return error("Invalid YAML merge source.", at, "Merge a mapping or a sequence of mappings.");
    case "tag":
      throw new TypeError(`Unexpected ${problem.code} problem under the recipe.yml policy`);
  }
};

const parseYaml = ({ source, content }: RecipeYamlParseOptions): unknown => {
  const document = readYamlDocument(content, PLAIN_YAML_POLICY);
  const guardKeys = (node: YamlNode): void => {
    switch (node.kind) {
      case "mapping":
        for (const entry of node.entries) {
          if (entry.key === "__proto__") {
            const line = yamlLine(document, entry.keySpan.start).number;
            throw new RecipeManifestParseError({
              source,
              line,
              column: undefined,
              message: `Reserved key \`__proto__\` is not allowed at line ${line}`,
              remediation: `Correct the YAML syntax in ${source} at line ${line}.`,
            });
          }
          guardKeys(entry.value);
        }
        return;
      case "sequence":
        for (const item of node.items) guardKeys(item.value);
        return;
      case "scalar":
      case "alias":
        return;
      case "tagged":
        throw new TypeError(`Unexpected ${node.kind} node under the recipe.yml policy`);
    }
  };
  guardKeys(document.root);
  return yamlDocumentValue(document);
};

export const parseRecipeYaml = (
  options: RecipeYamlParseOptions,
): Effect.Effect<unknown, RecipeManifestParseError> =>
  Effect.try({
    try: () => parseYaml(options),
    catch: (cause) =>
      cause instanceof YamlReadError
        ? failure(options, cause.problem)
        : cause instanceof RecipeManifestParseError
          ? cause
          : new RecipeManifestParseError({
              message: cause instanceof Error ? cause.message : "Failed to parse recipe.yml.",
              source: options.source,
              line: undefined,
              column: undefined,
              remediation: `Inspect ${options.source} and correct the recipe manifest so it parses as valid YAML.`,
              cause,
            }),
  });
