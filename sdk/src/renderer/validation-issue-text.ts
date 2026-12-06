import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";

const isTerminalControl = (codePoint: number): boolean =>
  (codePoint >= 0x00 && codePoint <= 0x1f) || (codePoint >= 0x7f && codePoint <= 0x9f);

export const escapeDiagnosticText = (text: string): string =>
  Array.from(text, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && isTerminalControl(codePoint)
      ? `\\u${codePoint.toString(16).padStart(4, "0")}`
      : character;
  }).join("");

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
  const sourcePath = typeof source === "object" && source !== null ? Reflect.get(source, "path") : undefined;
  const authored = issuePathText(sourcePath);
  const recipe =
    typeof source === "object" && source !== null && Reflect.get(source, "layer") === "recipe"
      ? Reflect.get(source, "recipe")
      : undefined;
  const location =
    typeof sourceFile === "string"
      ? `${escapeDiagnosticText(redact(sourceFile))}${typeof line === "number" ? `:${line}` : ""}: `
      : "";
  const original =
    authored !== undefined && authored.length > 0 && authored !== where
      ? ` (authored ${escapeDiagnosticText(redact(authored))})`
      : "";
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
  return `${location}${where.length === 0 ? "" : `${redact(where)}: `}${shownMessage}${hint}${original}${declaring}${relations}`;
};
