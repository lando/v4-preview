import { type YamlPosition, type YamlProblem, plainYamlScalarProblem } from "@lando/sdk/yaml";

export interface ManifestYamlDiagnostic {
  /** Names the construct and its line, never the authored value. */
  readonly message: string;
  readonly at?: Partial<YamlPosition>;
  /** Absent when the only fix is to correct the syntax at that line. */
  readonly remediation?: string;
}

/** Explain why a `recipe.yml` or `template.yml` is not in the YAML Lando reads. */
export const describeManifestYamlProblem = (file: string, problem: YamlProblem): ManifestYamlDiagnostic => {
  if (problem.code === "size")
    return {
      message: `${file} exceeds the maximum input size: ${problem.bytes} bytes > ${problem.limit} bytes.`,
      remediation: "Split the document or raise the configured maximum input size.",
    };
  const { at } = problem;
  const located = (message: string, remediation?: string): ManifestYamlDiagnostic => ({
    message: `${message.replace(/\.$/u, "")} at line ${at.line}, column ${at.column}.`,
    at,
    ...(remediation === undefined ? {} : { remediation }),
  });
  switch (problem.code) {
    case "line-break":
      return located(
        `Unsupported line break character ${problem.character}`,
        "Save the file with LF or CRLF line endings.",
      );
    case "depth":
      return {
        message: `${file} nesting depth exceeds the maximum depth of ${problem.limit} at line ${at.line}.`,
        at: { line: at.line },
        remediation: "Reduce block and flow nesting or raise the configured maximum depth.",
      };
    case "tab":
      return located("Tabs are not allowed in YAML indentation", "Indent with spaces.");
    case "line":
      return located("Malformed YAML");
    case "indentation":
      return located("Malformed YAML indentation");
    case "colon-space":
      return located(
        "Add a space after ':' in a YAML mapping",
        "Separate the mapping key from its value with a space.",
      );
    case "empty-item":
      return located(
        "A list item needs its value on the - line",
        "Write the item's first key or its value after the -.",
      );
    case "block-scalar":
      return located(
        "Block scalar indentation indicators are not supported",
        "Remove the indentation digit from the block scalar header.",
      );
    case "nested-sequence": {
      const indicator = plainYamlScalarProblem("-", "block");
      if (!indicator) throw new TypeError("Expected a YAML indicator diagnostic");
      return located(indicator.message, indicator.remediation);
    }
    case "flow":
      return located(`Malformed YAML flow ${problem.opener === "{" ? "mapping" : "array"}`);
    case "flow-mapping":
      return located(
        `Inline objects are not supported in ${file}`,
        "Write an indented block mapping instead.",
      );
    case "duplicate-key":
      return {
        message: `Duplicate key ${JSON.stringify(problem.key)} at line ${at.line}, column ${at.column} (first declared at line ${problem.first.line}, column ${problem.first.column}).`,
        at,
        remediation: "Keep one entry for the key, combining its settings if needed.",
      };
    case "scalar":
      return located(problem.message, problem.remediation);
    case "quoted":
      return located(
        "Malformed quoted YAML value",
        "Write one complete quoted scalar with matching delimiters.",
      );
    case "anchor":
      return problem.form === "second"
        ? located("A YAML value can have only one anchor", "Remove the extra anchor.")
        : located("Duplicate YAML anchor", "Give each anchor a unique name.");
    case "alias":
      return located(
        problem.form === "unknown" ? "Unknown YAML alias" : "Recursive YAML alias",
        "Define the anchor before use and avoid recursive aliases.",
      );
    case "alias-limit":
      return located("YAML alias expansion limit exceeded", "Reduce repeated or nested aliases.");
    case "merge":
      return located("Invalid YAML merge source", "Merge a mapping or a sequence of mappings.");
    case "tag":
      throw new TypeError(`Unexpected ${problem.code} problem under the ${file} policy`);
  }
};
