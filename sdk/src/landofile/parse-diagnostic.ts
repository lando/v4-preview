import { LandofileParseError } from "../errors/landofile.ts";
import { type YamlPosition, type YamlProblem, YamlReadError } from "../yaml/reader.ts";
import { flowMappingRemediation } from "./flow-mapping-remediation.ts";

export type ParseCoordinates =
  | { readonly space: "authored"; readonly columnOffset: number }
  | { readonly space: "rendered" };

class YamlSyntaxError extends LandofileParseError {}

export const parseError = (
  filePath: string,
  message: string,
  line?: number,
  column?: number,
  remediation?: string,
): LandofileParseError =>
  remediation === undefined
    ? new YamlSyntaxError({
        message,
        filePath,
        line,
        column,
        remediation: `Correct the YAML syntax in ${filePath}${line === undefined ? "" : ` at line ${line}`}.`,
      })
    : new LandofileParseError({ message, filePath, line, column, remediation });

const referenceFix =
  "Define each anchor once before use, avoid recursive aliases, and merge only mapping aliases.";
const fromProblem = (
  p: Exclude<YamlProblem, { code: "duplicate-key" }>,
  file: string,
  text: string,
): LandofileParseError => {
  if (p.code === "size")
    return parseError(
      file,
      `Landofile exceeds the maximum input size: ${p.bytes} bytes > ${p.limit} bytes`,
      undefined,
      undefined,
      "Split the document or raise the configured maximum input size.",
    );
  const { line, column } = p.at;
  const located = (message: string, fix?: string) => parseError(file, message, line, column, fix);
  switch (p.code) {
    case "depth":
      return parseError(
        file,
        `Landofile nesting depth exceeds the maximum depth of ${p.limit} at line ${line}`,
        line,
        undefined,
        "Reduce block and flow nesting or raise the configured maximum depth.",
      );
    case "tab":
      return located(
        `Tabs are not allowed in YAML indentation at line ${line}, column ${column}`,
        "Indent with spaces.",
      );
    case "line-break":
      return located(
        `Unsupported line break character ${p.character} at line ${line}, column ${column}`,
        "Save the file with LF or CRLF line endings.",
      );
    case "line":
      return located(`Malformed YAML at line ${line}`);
    case "indentation":
      return located(`Malformed YAML indentation at line ${line}`);
    case "colon-space":
      return located(
        "Add a space after ':' in a YAML mapping.",
        "Separate the mapping key from its value with a space.",
      );
    case "empty-item":
      return located(
        `A list item needs its value on the - line at line ${line}`,
        "Write the item's first key or its value after the -.",
      );
    case "nested-sequence":
      return located(
        "Nested block sequences are not supported in Landofiles.",
        "Use a flow list for the nested sequence or quote the whole value to read it as a string.",
      );
    case "flow":
      return located(`Malformed YAML flow ${p.opener === "{" ? "mapping" : "array"}.`);
    case "scalar":
      return located(p.message, p.remediation);
    case "quoted":
      return parseError(file, "Malformed YAML quoted scalar.", p.token.line, p.token.column);
    case "flow-mapping":
      return located(
        `${p.form === "pair" ? "Flow mappings" : "Inline objects"} are not supported in Landofiles at line ${line}. Use an indented block mapping instead.`,
        flowMappingRemediation(
          text.slice(p.span.start, p.span.end),
          p.parentKey === undefined ? {} : { parentKey: p.parentKey },
        ),
      );
    case "block-scalar":
      return located(
        "Block scalar indentation indicators are not supported in Landofiles.",
        "Remove the indentation digit from the block scalar header.",
      );
    case "tag": {
      const at = p.member ?? p.at;
      const directive = (message: string) =>
        parseError(
          file,
          message,
          at.line,
          at.column,
          "Use !override with an explicit value, or !reset with an ignored scalar or empty collection, on a mapping member.",
        );
      switch (p.form) {
        case "root":
          return parseError(
            file,
            "Merge directives are not supported at document roots.",
            line,
            1,
            "Apply the directive to a mapping member, or override the containing collection.",
          );
        case "position":
          return located(
            "YAML tags are supported only as !override or !reset on mapping member values.",
            "Apply !reset to a mapping key, or !override the containing value with a complete valid replacement.",
          );
        case "second":
          return directive("A merge directive cannot carry a second YAML tag.");
        case "payload-missing":
          return directive("!override requires an explicit value or an indented payload.");
        case "payload-populated":
          return directive("!reset does not accept a populated collection payload.");
      }
      return p satisfies never;
    }
    case "anchor":
      return p.form === "second"
        ? located(
            `A YAML value can have only one anchor at line ${line}`,
            "Remove the extra anchor and point its aliases at the one that remains.",
          )
        : located(`Duplicate YAML anchor &${p.name}.`, referenceFix);
    case "alias":
      return located(
        p.form === "unknown"
          ? `Unknown YAML alias *${p.name}.`
          : `Detected a recursive YAML alias graph through *${p.name}.`,
        referenceFix,
      );
    case "alias-limit":
      return p.form === "depth"
        ? located(`YAML alias graph exceeded the maximum depth of ${p.limit}.`, referenceFix)
        : located(
            `Resolving YAML aliases exceeded the maximum of ${p.limit} expanded nodes.`,
            "Reduce how many times aliases re-expand anchors that themselves contain aliases.",
          );
    case "merge":
      return p.form === "tagged"
        ? located(
            "YAML merge key << cannot use a Landofile merge directive as its source.",
            "Put !override or !reset on the target member instead of the << merge source.",
          )
        : located("YAML merge target must be a mapping or a sequence of mappings.", referenceFix);
  }
};

export const yamlParseFailure = (
  cause: unknown,
  filePath: string,
  text: string,
  coordinates?: ParseCoordinates,
): LandofileParseError => {
  const coordinateSpace = coordinates?.space ?? "authored";
  const columnOffset = coordinates?.space === "authored" ? coordinates.columnOffset : 0;
  const problem = cause instanceof YamlReadError ? cause.problem : undefined;
  if (problem?.code === "duplicate-key") {
    const shift = ({ line, column }: YamlPosition) => ({ line, column: column + columnOffset });
    const first = shift(problem.first);
    const repeated = shift(problem.at);
    const prefix = coordinateSpace === "rendered" ? "rendered YAML " : "";
    return new LandofileParseError({
      filePath,
      line: coordinateSpace === "authored" ? repeated.line : undefined,
      column: coordinateSpace === "authored" ? repeated.column : undefined,
      duplicateKey: { coordinateSpace, first, repeated },
      message: `Duplicate mapping key ${JSON.stringify(problem.key)} at ${prefix}line ${repeated.line}, column ${repeated.column} (first at ${prefix}line ${first.line}, column ${first.column}).`,
      remediation: "Combine the entries under one key or remove the unwanted entry.",
    });
  }
  const error = problem ? fromProblem(problem, filePath, text) : cause;
  if (error instanceof LandofileParseError) {
    if (coordinateSpace === "rendered") {
      const location =
        error.line === undefined
          ? ""
          : ` at line ${error.line}${error.column === undefined ? "" : `, column ${error.column}`}`;
      return new LandofileParseError({
        ...error,
        message: `Rendered YAML${location}: ${error.message}`,
        line: undefined,
        column: undefined,
        remediation:
          error instanceof YamlSyntaxError
            ? `Correct the template in ${filePath} so it renders valid YAML.`
            : error.remediation,
      });
    }
    if (columnOffset === 0 || error.column === undefined) return error;
    return new LandofileParseError({
      ...error,
      message: error.message,
      line: error.line,
      column: error.column + columnOffset,
    });
  }
  return new LandofileParseError({
    message: cause instanceof Error ? cause.message : "Failed to parse Landofile.",
    filePath,
    line: undefined,
    column: undefined,
    remediation: `Inspect ${filePath} and correct the Landofile so it parses as valid YAML.`,
    cause,
  });
};
