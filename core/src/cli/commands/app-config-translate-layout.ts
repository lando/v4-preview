import type { ConfigTranslateOutput } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";

const FIELD_IN_PROSE = /(?<![\w.-])([\w.-]+)["'`*)\]]*\s*:\s*(?=\S)/gu;

/**
 * Mask secrets in authored comments before a preview is encoded. The redactor finds `KEY: value` only at
 * the start of a line, so each block is read without its `#` and marked again afterwards. A comment can
 * also name a secret in the middle of a sentence, which hides the rest of that line.
 */
export const maskOutputLayouts = (
  outputs: ReadonlyArray<ConfigTranslateOutput>,
  redactor: Redactor,
): ReadonlyArray<ConfigTranslateOutput> => {
  // JSON output is redacted once more in encoded form, where an unquoted secret at the end of a line takes the
  // escaped line break with it and hides the next setting. A trailing space ends the secret first (#1691).
  const guarded = (line: string): string =>
    redactor.redactString(JSON.stringify(`${line}\n`)).endsWith('\\n"') ? line : `${line} `;
  const maskProse = (line: string): string => {
    for (const { 0: field, 1: name, index } of line.matchAll(FIELD_IN_PROSE)) {
      if (redactor.redactString(`${name}: x`) !== `${name}: x`)
        return `${line.slice(0, index + field.length)}[redacted]`;
    }
    return line;
  };
  const mask = (lines: ReadonlyArray<string>): string[] => {
    if (lines.length === 0) return [];
    const marks = lines.map((line) => /^(?:#+ ?)?/u.exec(line)?.[0] ?? "");
    const masked = redactor
      .redactString(lines.map((line, index) => line.slice(marks[index]?.length)).join("\n"))
      .split("\n")
      .map(maskProse);
    // A masked multi-line value can shorten the block, and then no mark belongs to its line any more.
    return masked.map((line, index) => {
      if (masked.length === lines.length) return guarded(`${marks[index]}${line}`);
      return line === "" ? "" : guarded(`# ${line}`);
    });
  };
  return outputs.map(({ layout, ...output }) =>
    layout === undefined
      ? output
      : {
          ...output,
          layout: layout.map(({ path, above, inline, below }) => ({
            path,
            ...(above === undefined ? {} : { above: mask(above) }),
            ...(inline === undefined ? {} : { inline: mask([inline]).join(" ") }),
            ...(below === undefined ? {} : { below: mask(below) }),
          })),
        },
  );
};
