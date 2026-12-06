import { RecipeManifestParseError } from "@lando/sdk/errors";
import { flowMappingRemediation } from "@lando/sdk/landofile/flow-mapping-remediation";
import {
  YamlScalarSyntaxError,
  decodeYamlQuotedScalar,
  plainYamlScalarProblem,
  resolveYamlPlainKey,
  resolveYamlPlainScalar,
} from "@lando/sdk/yaml";

const syntaxRemediation = (source: string, line?: number): string =>
  line === undefined
    ? `Correct the YAML syntax in ${source}.`
    : `Correct the YAML syntax in ${source} at line ${line}.`;

export const parseError = (
  source: string,
  message: string,
  line?: number,
  column?: number,
  remediation?: string,
): RecipeManifestParseError =>
  new RecipeManifestParseError({
    message,
    source,
    line,
    column,
    remediation: remediation ?? syntaxRemediation(source, line),
  });

export interface ScalarLocation {
  readonly source: string;
  readonly line: number;
  readonly column: number;
}

const located = <T>(at: ScalarLocation, decode: () => T): T => {
  try {
    return decode();
  } catch (error) {
    if (!(error instanceof YamlScalarSyntaxError)) throw error;
    throw parseError(at.source, error.message, at.line, at.column + error.offset, error.remediation);
  }
};

export const checkPlainKey = (key: string, at: ScalarLocation): void => {
  located(at, () => resolveYamlPlainKey(key));
};

const parseInlineArray = (value: string, at: ScalarLocation): ReadonlyArray<unknown> => {
  const inner = value.slice(1, -1);
  if (inner.trim() === "") return [];
  const parts: { readonly text: string; readonly offset: number }[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  let tokenStart = true;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (quote !== undefined) {
      if (quote === '"' && char === "\\") index++;
      else if (char === quote) {
        if (quote === "'" && inner[index + 1] === "'") index++;
        else quote = undefined;
      }
      continue;
    }
    if (char === undefined || /\s/.test(char)) continue;
    // Only a token's first character opens a quote or a nested collection; later ones are
    // plain text that the shared codec reports as flow punctuation inside the item.
    if ((char === '"' || char === "'") && tokenStart) {
      quote = char;
      tokenStart = false;
    } else if ((char === "[" || char === "{") && tokenStart) {
      depth++;
      tokenStart = true;
    } else if ((char === "]" || char === "}") && depth > 0) {
      depth--;
      tokenStart = false;
    } else if (char === ",") {
      if (depth === 0) {
        const part = inner.slice(start, index);
        if (part.trim() === "")
          throw parseError(at.source, "Malformed YAML flow array", at.line, at.column + 1 + index);
        parts.push({ text: part, offset: start });
        start = index + 1;
      }
      tokenStart = true;
    } else tokenStart = false;
  }
  if (quote !== undefined || depth !== 0)
    throw parseError(at.source, "Malformed YAML flow array", at.line, at.column);
  const last = inner.slice(start);
  if (last.trim() !== "") parts.push({ text: last, offset: start });
  return parts.map(({ text, offset }) =>
    parseScalar(text, { ...at, column: at.column + 1 + offset }, { context: "flow" }),
  );
};

export const parseScalar = (
  value: string,
  at: ScalarLocation,
  options: { readonly parentKey?: string; readonly context?: "block" | "flow" } = {},
): unknown => {
  const { source, line } = at;
  const { parentKey, context = "block" } = options;
  const trimmed = value.trim();
  const column = at.column + value.length - value.trimStart().length;
  if (trimmed === "") return "";
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) throw parseError(source, "Malformed YAML flow array", line, column);
    return parseInlineArray(trimmed, { ...at, column });
  }
  if (trimmed.startsWith("{")) {
    if (!trimmed.endsWith("}")) throw parseError(source, "Malformed YAML flow mapping", line, column);
    const suggestion = flowMappingRemediation(trimmed, parentKey === undefined ? {} : { parentKey });
    throw parseError(
      source,
      `Inline objects are not supported in recipe.yml at line ${line}. ${suggestion}`,
      line,
      column,
      suggestion,
    );
  }
  return located({ ...at, column }, () => {
    if (trimmed.startsWith('"') || trimmed.startsWith("'")) return decodeYamlQuotedScalar(trimmed);
    const problem = plainYamlScalarProblem(trimmed, context);
    if (problem !== undefined)
      throw parseError(source, problem.message, line, column + problem.offset, problem.remediation);
    return resolveYamlPlainScalar(trimmed);
  });
};
