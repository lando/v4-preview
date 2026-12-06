import { formatValidationIssuePath } from "@lando/sdk/schema";
import type { RedactComponent } from "./diagnostic-report.ts";
import { escapeDiagnosticText } from "./diagnostic-text.ts";

/** One `<path>: <message>` line; `redact` masks each component before the line is composed. */
export const formatStructuredIssue = (issue: unknown, redact: RedactComponent): string | undefined => {
  if (typeof issue !== "object" || issue === null) return undefined;
  const path = Reflect.get(issue, "path");
  const message = Reflect.get(issue, "message");
  const suggestion = Reflect.get(issue, "suggestion");
  if (typeof message !== "string" || !Array.isArray(path)) return undefined;
  const segments: Array<string | number> = [];
  for (const segment of path) {
    if (typeof segment !== "string" && typeof segment !== "number") return undefined;
    segments.push(segment);
  }
  const where = formatValidationIssuePath(segments);
  const shownMessage = redact(message);
  const hint =
    typeof suggestion === "string" ? `${/[.?!:]$/.test(shownMessage) ? "" : "."} ${redact(suggestion)}` : "";
  const source = Reflect.get(issue, "source");
  const sourceFile = typeof source === "object" && source !== null ? Reflect.get(source, "file") : undefined;
  const sourcePath = typeof source === "object" && source !== null ? Reflect.get(source, "path") : undefined;
  const authored =
    Array.isArray(sourcePath) && sourcePath.every((key) => typeof key === "string" || typeof key === "number")
      ? formatValidationIssuePath(sourcePath)
      : undefined;
  const recipe =
    typeof source === "object" && source !== null && Reflect.get(source, "layer") === "recipe"
      ? Reflect.get(source, "recipe")
      : undefined;
  const location = typeof sourceFile === "string" ? `${escapeDiagnosticText(redact(sourceFile))}: ` : "";
  const original =
    authored !== undefined && authored.length > 0 && authored !== where
      ? ` (authored ${escapeDiagnosticText(redact(authored))})`
      : "";
  const declaring = typeof recipe === "string" ? ` (recipe ${escapeDiagnosticText(redact(recipe))})` : "";
  return `${location}${where.length === 0 ? "" : `${redact(where)}: `}${shownMessage}${hint}${original}${declaring}`;
};
