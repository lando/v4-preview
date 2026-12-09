import {
  PLAIN_YAML_POLICY,
  type YamlPosition,
  type YamlProblem,
  YamlReadError,
  plainYamlScalarProblem,
  readYamlDocument,
  yamlDocumentValue,
} from "@lando/sdk/yaml";
import { retainConfigReferences } from "./config-yaml-reference.ts";
export class MinimalYamlError extends Error {
  readonly line: number | undefined;
  readonly column: number | undefined;
  readonly remediation: string;

  constructor(
    category: string,
    at: YamlPosition | undefined,
    options: { readonly remediation?: string | undefined; readonly detail?: string } = {},
  ) {
    super(
      `${category.replace(/\.$/, "")}${at === undefined ? "" : ` at line ${at.line}, column ${at.column}`}${options.detail ?? ""}`,
    );
    this.name = "MinimalYamlError";
    this.line = at?.line;
    this.column = at?.column;
    this.remediation =
      options.remediation ?? "Fix the YAML syntax with `lando config edit` or edit the file directly.";
  }
}

export class DuplicateYamlKeyError extends MinimalYamlError {
  readonly _tag = "DuplicateYamlKeyError";

  constructor(
    readonly key: string,
    readonly first: YamlPosition,
    readonly repeated: YamlPosition,
  ) {
    super(`Duplicate key ${JSON.stringify(key)}`, repeated, {
      remediation: "Keep one entry for the key, combining its settings if needed.",
      detail: ` (first declared at line ${first.line}, column ${first.column}).`,
    });
    this.name = this._tag;
  }
}

const configError = (problem: YamlProblem): MinimalYamlError => {
  if (problem.code === "size")
    return new MinimalYamlError(
      `config.yml exceeds the maximum input size: ${problem.bytes} bytes > ${problem.limit} bytes`,
      undefined,
      {
        remediation: "Split the document or raise the configured maximum input size.",
      },
    );
  const error = (category: string, remediation?: string) =>
    new MinimalYamlError(category, problem.at, { remediation });
  switch (problem.code) {
    case "line-break":
      return error(
        `Unsupported line break character ${problem.character}`,
        "Save the file with LF or CRLF line endings.",
      );
    case "tab":
      return error("Tabs are not allowed in YAML indentation", "Indent with spaces.");
    case "line":
      return error("Malformed YAML");
    case "indentation":
      return error("Malformed YAML indentation");
    case "colon-space":
      return error(
        "Add a space after ':' in a YAML mapping",
        "Separate the mapping key from its value with a space.",
      );
    case "empty-item":
      return error(
        "A list item needs its value on the - line",
        "Write the item's first key or its value after the -.",
      );
    case "nested-sequence": {
      const indicator = plainYamlScalarProblem("-", "block");
      if (!indicator) throw new TypeError("Expected a sequence indicator diagnostic");
      return error(indicator.message, indicator.remediation);
    }
    case "flow":
      return new MinimalYamlError("Unsupported YAML value", problem.at, {
        detail: `: malformed YAML flow ${problem.opener === "{" ? "mapping" : "array"}.`,
      });
    case "block-scalar":
      return error(
        "Block scalar indentation indicators are not supported",
        "Remove the indentation digit from the block scalar header.",
      );
    case "duplicate-key":
      return new DuplicateYamlKeyError(problem.key, problem.first, problem.at);
    case "scalar":
      return error(problem.message, problem.remediation);
    case "quoted":
      return error(
        "Malformed quoted YAML value",
        "Write one complete quoted scalar with matching delimiters.",
      );
    case "depth":
      return error(
        `config.yml nesting depth exceeds the maximum depth of ${problem.limit}`,
        "Reduce block and flow nesting or raise the configured maximum depth.",
      );
    case "flow-mapping":
      return error("Inline objects are not supported", "Write an indented block mapping instead.");
    case "anchor":
      return problem.form === "second"
        ? error("A YAML value can have only one anchor", "Remove the extra anchor.")
        : error("Duplicate YAML anchor", "Give each anchor a unique name.");
    case "alias":
      return error(
        problem.form === "unknown" ? "Unknown YAML alias" : "Recursive YAML alias",
        "Define the anchor before use and avoid recursive aliases.",
      );
    case "alias-limit":
      return error("YAML alias expansion limit exceeded", "Reduce repeated or nested aliases.");
    case "merge":
      return error("Invalid YAML merge source", "Merge a mapping or a sequence of mappings.");
    case "tag":
      throw new TypeError(`Unexpected ${problem.code} problem under the config.yml policy`);
  }
};

export const parseMinimalYaml = (text: string): Record<string, unknown> => {
  try {
    const document = readYamlDocument(text, PLAIN_YAML_POLICY);
    const tree = yamlDocumentValue(document);
    retainConfigReferences(tree, document);
    return tree;
  } catch (cause) {
    if (!(cause instanceof YamlReadError)) throw cause;
    throw configError(cause.problem);
  }
};
