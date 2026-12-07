const ESC = String.fromCharCode(27);
const dimLine = (line: string): string => `${ESC}[2m${line}${ESC}[22m`;

/** Dim secondary diagnostic lines. Call only after redaction on a decorated lando surface. */
export const dimBugReportDetails = (text: string): string => {
  const lines = text.split("\n");
  const detailsStart = lines.findIndex((line) => line.startsWith("code: "));
  if (detailsStart === -1) return text;
  let additional = false;
  let additionalDetails = false;
  return lines
    .map((line, index) => {
      if (index >= detailsStart) return dimLine(line);
      if (/^(?:Rollback also failed|Cleanup also failed|Also failed) \(/u.test(line)) {
        additional = true;
        additionalDetails = false;
        return line;
      }
      // Details follow the remediation; a block without remediation stays undimmed.
      if (additional && line.startsWith("  ↳ ")) {
        additionalDetails = true;
        return line;
      }
      return additionalDetails ? dimLine(line) : line;
    })
    .join("\n");
};
