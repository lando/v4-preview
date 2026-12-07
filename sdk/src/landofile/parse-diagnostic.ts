import { LandofileParseError } from "../errors/landofile.ts";

export interface KeyPosition {
  readonly line: number;
  readonly column: number;
}

export type ParseCoordinates =
  | { readonly space: "authored"; readonly columnOffset: number }
  | { readonly space: "rendered" };

export class RepeatedMappingKey extends Error {
  constructor(
    readonly key: string,
    readonly first: KeyPosition,
    readonly repeated: KeyPosition,
  ) {
    super("Duplicate mapping key.");
  }
}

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

export const yamlParseFailure = (
  cause: unknown,
  filePath: string,
  coordinates?: ParseCoordinates,
): LandofileParseError => {
  const coordinateSpace = coordinates?.space ?? "authored";
  const columnOffset = coordinates?.space === "authored" ? coordinates.columnOffset : 0;
  if (cause instanceof RepeatedMappingKey) {
    const shift = ({ line, column }: KeyPosition) => ({ line, column: column + columnOffset });
    const first = shift(cause.first);
    const repeated = shift(cause.repeated);
    const prefix = coordinateSpace === "rendered" ? "rendered YAML " : "";
    return new LandofileParseError({
      filePath,
      line: coordinateSpace === "authored" ? repeated.line : undefined,
      column: coordinateSpace === "authored" ? repeated.column : undefined,
      duplicateKey: { coordinateSpace, first, repeated },
      message: `Duplicate mapping key ${JSON.stringify(cause.key)} at ${prefix}line ${repeated.line}, column ${repeated.column} (first at ${prefix}line ${first.line}, column ${first.column}).`,
      remediation: "Combine the entries under one key or remove the unwanted entry.",
    });
  }
  if (cause instanceof LandofileParseError) {
    if (coordinateSpace === "rendered") {
      const location =
        cause.line === undefined
          ? ""
          : ` at line ${cause.line}${cause.column === undefined ? "" : `, column ${cause.column}`}`;
      return new LandofileParseError({
        ...cause,
        message: `Rendered YAML${location}: ${cause.message}`,
        line: undefined,
        column: undefined,
        remediation:
          cause instanceof YamlSyntaxError
            ? `Correct the template in ${filePath} so it renders valid YAML.`
            : cause.remediation,
      });
    }
    if (columnOffset === 0 || cause.column === undefined) return cause;
    return new LandofileParseError({
      ...cause,
      message: cause.message,
      line: cause.line,
      column: cause.column + columnOffset,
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
