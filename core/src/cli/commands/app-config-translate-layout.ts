import type { ConfigTranslateOutput } from "@lando/sdk/schema";
import { type Redactor, redactProseField } from "@lando/sdk/secrets";

/**
 * Mask secrets in authored comments before a preview is encoded. The redactor finds `KEY: value` only at
 * the start of a line, so each block is read without its `#` and marked again afterwards. A comment can
 * also name a secret in the middle of a sentence, which hides the rest of that line.
 */
export const maskOutputLayouts = (
  outputs: ReadonlyArray<ConfigTranslateOutput>,
  redactor: Redactor,
): ReadonlyArray<ConfigTranslateOutput> => {
  const mask = (lines: ReadonlyArray<string>): string[] => {
    if (lines.length === 0) return [];
    const marks = lines.map((line) => /^(?:#+ ?)?/u.exec(line)?.[0] ?? "");
    const masked = redactor
      .redactString(lines.map((line, index) => line.slice(marks[index]?.length)).join("\n"))
      .split("\n")
      .map(redactProseField);
    // A masked multi-line value can shorten the block, and then no mark belongs to its line any more.
    return masked.map((line, index) => {
      if (masked.length === lines.length) return `${marks[index]}${line}`;
      return line === "" ? "" : `# ${line}`;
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
