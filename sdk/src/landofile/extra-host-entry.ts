import type { ExpressionSegment, ExpressionTemplate } from "../expressions/ast.ts";

const templateOf = (segments: readonly ExpressionSegment[]): ExpressionTemplate => ({
  whole: segments.length === 1 && segments[0]?.kind === "InterpolationSegment",
  segments,
});

/** A list-form `extra_hosts` entry split at its first literal separator, not at punctuation inside a tag. */
export const extraHostTemplates = (
  template: ExpressionTemplate,
): { readonly host: ExpressionTemplate; readonly address: ExpressionTemplate } | undefined => {
  for (const [index, segment] of template.segments.entries()) {
    if (segment.kind !== "LiteralSegment") continue;
    const separator = segment.text.search(/[:=]/);
    if (separator < 0) continue;
    const left = segment.text.slice(0, separator);
    const right = segment.text.slice(separator + 1);
    return {
      host: templateOf([...template.segments.slice(0, index), ...(left ? [{ ...segment, text: left }] : [])]),
      address: templateOf([
        ...(right ? [{ ...segment, text: right }] : []),
        ...template.segments.slice(index + 1),
      ]),
    };
  }
  return undefined;
};
