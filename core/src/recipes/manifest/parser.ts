import { describeManifestYamlProblem } from "@lando/scaffold/manifest-yaml";
import { RecipeManifestParseError } from "@lando/sdk/errors";
import {
  PLAIN_YAML_POLICY,
  type YamlNode,
  type YamlProblem,
  YamlReadError,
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
  const { message, at, remediation } = describeManifestYamlProblem("recipe.yml", problem);
  return new RecipeManifestParseError({
    source: options.source,
    message,
    line: at?.line,
    column: at?.column,
    remediation:
      remediation ??
      `Correct the YAML syntax in ${options.source}${at?.line === undefined ? "" : ` at line ${at.line}`}.`,
  });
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
