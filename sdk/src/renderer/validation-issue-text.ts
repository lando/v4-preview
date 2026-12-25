import type { TaggedErrorJson } from "../schema/machine-output.ts";
import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";

// Control characters, line separators, and characters that show nothing or reorder what is around them.
const UNSEEN = /[\p{Cc}\u2028\u2029\p{Default_Ignorable_Code_Point}]/u;
const EMOJI_OR_UNSEEN = /\p{RGI_Emoji}|[\p{Cc}\u2028\u2029\p{Default_Ignorable_Code_Point}]/gv;

/** Write out every character that a terminal would act on or hide. The joiners inside an emoji stay. */
export const escapeDiagnosticText = (text: string): string =>
  UNSEEN.test(text)
    ? text.replace(EMOJI_OR_UNSEEN, (match) => {
        const codePoint = match.codePointAt(0) ?? 0;
        if (!UNSEEN.test(String.fromCodePoint(codePoint))) return match;
        const hex = codePoint.toString(16);
        return codePoint > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
      })
    : text;

const issuePathText = (path: unknown): string | undefined => {
  if (!Array.isArray(path)) return undefined;
  const segments: Array<string | number> = [];
  for (const segment of path) {
    if (typeof segment !== "string" && typeof segment !== "number") return undefined;
    segments.push(segment);
  }
  return formatValidationIssuePath(segments);
};

const sourceName = (source: unknown): string | undefined => {
  if (typeof source !== "object" || source === null) return undefined;
  const file = Reflect.get(source, "file");
  if (typeof file === "string") return file;
  const variable = Reflect.get(source, "variable");
  if (Reflect.get(source, "layer") === "env" && typeof variable === "string") return variable;
  return undefined;
};

/** A selector describes the source. Keep the effective path visible if the entry moved. */
export const formatDiagnosticPaths = (
  effective: string,
  indexed: string | undefined,
  displayPath: unknown,
) => {
  if (!indexed) return { primary: effective };
  const authored = typeof displayPath === "string" ? displayPath : indexed;
  return effective === indexed ? { primary: authored } : { primary: effective, authored };
};

/** One `<path>: <message>` line. Omit `redact` only for already-projected diagnostics. */
export const formatStructuredIssue = (
  issue: unknown,
  redact: (component: string) => string = (text) => text,
): string | undefined => {
  if (typeof issue !== "object" || issue === null) return undefined;
  const where = issuePathText(Reflect.get(issue, "path"));
  const message = Reflect.get(issue, "message");
  const suggestion = Reflect.get(issue, "suggestion");
  if (typeof message !== "string" || where === undefined) return undefined;
  const shownMessage = redact(message);
  const hint =
    typeof suggestion === "string" ? `${/[.?!:]$/.test(shownMessage) ? "" : "."} ${redact(suggestion)}` : "";
  const source = Reflect.get(issue, "source");
  const sourceFile = sourceName(source);
  const line = Reflect.get(issue, "line");
  const column = Reflect.get(issue, "column");
  const position =
    typeof line === "number" ? `:${line}${typeof column === "number" ? `:${column}` : ""}` : "";
  const sourcePath = typeof source === "object" && source !== null ? Reflect.get(source, "path") : undefined;
  const { primary, authored } = formatDiagnosticPaths(
    where,
    issuePathText(sourcePath),
    Reflect.get(issue, "displayPath"),
  );
  const recipe =
    typeof source === "object" && source !== null && Reflect.get(source, "layer") === "recipe"
      ? Reflect.get(source, "recipe")
      : undefined;
  const location =
    typeof sourceFile === "string" ? `${escapeDiagnosticText(redact(sourceFile))}${position}: ` : "";
  const original = authored !== undefined ? ` (authored ${escapeDiagnosticText(redact(authored))})` : "";
  const declaring = typeof recipe === "string" ? ` (recipe ${escapeDiagnosticText(redact(recipe))})` : "";
  const related: unknown = Reflect.get(issue, "related");
  const relations = Array.isArray(related)
    ? related
        .flatMap((entry: unknown) => {
          if (typeof entry !== "object" || entry === null) return [];
          const path = issuePathText(Reflect.get(entry, "path"));
          if (path === undefined) return [];
          const name = sourceName(Reflect.get(entry, "source"));
          return [
            ` (related ${escapeDiagnosticText(redact(path))}${name === undefined ? "" : ` at ${escapeDiagnosticText(redact(name))}`})`,
          ];
        })
        .join("")
    : "";
  return `${location}${primary.length === 0 ? "" : `${escapeDiagnosticText(redact(primary))}: `}${shownMessage}${hint}${original}${declaring}${relations}`;
};

type Redact = (component: string) => string;

type FailureText = {
  readonly headline: string;
  readonly issueLines: readonly string[];
  readonly ownIssueLines: readonly string[];
  readonly failureLines: readonly string[];
  readonly summary: string;
};

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

const describe = (error: Readonly<Record<string, unknown>>, redact: Redact): FailureText => {
  const headline = typeof error.message === "string" ? redact(error.message) : "";
  const ownIssues = Array.isArray(error.issues)
    ? error.issues.flatMap((issue: unknown) => {
        const line = formatStructuredIssue(issue, redact);
        return line === undefined ? [] : [line];
      })
    : [];
  const failureLines: string[] = [];
  const issueLines = [...ownIssues];
  const wrapped = fields(error.cause).failures;
  // An error that wraps a list of missing secrets still has to name them.
  const failures = Array.isArray(error.failures)
    ? error.failures
    : Array.isArray(wrapped)
      ? wrapped.filter((value) => Array.isArray(fields(value).services))
      : [];
  for (const value of failures) {
    const member = fields(value);
    if (typeof member._tag !== "string" || typeof member.message !== "string") continue;
    const nested = describe(member, redact);
    if (Array.isArray(member.services) && typeof member.remediation === "string") {
      const services = member.services.filter((name) => typeof name === "string").join(", ");
      failureLines.push(`${redact(services)}: ${nested.headline} ${redact(member.remediation)}`);
      continue;
    }
    const location = fields(member.source);
    const path =
      issuePathText(member.path) ??
      issuePathText(member.sourcePath) ??
      issuePathText(location.path) ??
      (typeof member.configPath === "string" ? member.configPath : undefined);
    const line = `${path ? `${redact(path)}: ` : ""}${nested.headline}`;
    failureLines.push(line);
    const file = location.file ?? member.file ?? member.filePath ?? member.sourceFile ?? member.sourcePath;
    const row = location.line ?? member.line;
    const column = location.column ?? member.column;
    const layer = location.layer ?? member.layer;
    if (typeof file === "string") {
      const position = `${redact(file)}${typeof row === "number" ? `:${row}${typeof column === "number" ? `:${column}` : ""}` : ""}`;
      failureLines.push(`  at ${position}${typeof layer === "string" ? ` (${redact(layer)} layer)` : ""}`);
    }
    issueLines.push(...nested.issueLines);
    failureLines.push(...nested.ownIssueLines.map((issue) => `  ${issue}`), ...nested.failureLines);
    if (typeof member.outputTail === "string" && member.outputTail.length > 0)
      failureLines.push(
        ...redact(member.outputTail)
          .split("\n")
          .map((line) => `  ${line}`),
      );
    if (typeof member.remediation === "string") failureLines.push(`  ↳ ${redact(member.remediation)}`);
  }
  return {
    headline,
    issueLines,
    ownIssueLines: ownIssues,
    failureLines,
    summary: issueLines[0] === undefined ? headline : `${headline} ${issueLines[0]}`,
  };
};

/** Compose a projected diagnostic at the text boundary, never into an error's message. */
export const describeFailure = (
  error: typeof TaggedErrorJson.Type,
  redact: Redact = (text) => text,
): FailureText => describe(error, redact);
