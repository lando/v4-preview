import { Result } from "effect";
import { parseLandofileValueEither } from "../expressions/parser.ts";
import { secretReferenceSite } from "./secret-binding-sites.ts";
import { landofilePolicyPath } from "./variant-path.ts";

type ConfigPath = readonly (string | number)[];

/** Lists whose entries are `KEY=value` text: binding-site lists, service labels, and build args. */
export const keyValueEntryPath = (authored: ConfigPath): boolean => {
  const path = landofilePolicyPath(authored);
  return (
    secretReferenceSite(path) === "binding" ||
    (path[0] === "services" && path[2] === "labels" && path.length === 4) ||
    (path[0] === "services" && path[2] === "build" && path[3] === "args" && path.length === 5)
  );
};

const listEntry = (path: ConfigPath): boolean => typeof path.at(-1) === "number" && keyValueEntryPath(path);

/** Whether a list entry's `KEY` part, before the first `=`, holds anything but literal text. */
export const keyValueEntryHasExpression = (value: string, path: ConfigPath, filePath: string): boolean => {
  if (!listEntry(path)) return false;
  const equal = value.indexOf("=");
  const parsed = parseLandofileValueEither(equal < 0 ? value : value.slice(0, equal), { filePath });
  return (
    Result.isFailure(parsed) || parsed.success.segments.some((segment) => segment.kind !== "LiteralSegment")
  );
};

/** The text that may hold an expression: a list entry's value after its first `=`, or the whole value. */
export const keyValueEntryText = (value: string, path: ConfigPath): string =>
  listEntry(path) && value.includes("=") ? value.slice(value.indexOf("=") + 1) : value;

/** Why a list entry with an expression in its `KEY` part is refused. */
export const keyExpressionRefusal = (path: ConfigPath) => ({
  message: `Key expressions are not supported at ${path.join(".")}.`,
  suggestion: "Write the key before = as plain text; only the value after = can hold an expression.",
});
