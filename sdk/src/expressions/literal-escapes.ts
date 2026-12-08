const literalEscapes = [
  { opener: "{{", escaped: "{{{{" },
  { opener: "${", escaped: "$${" },
] as const;

export const matchLiteralEscape = (text: string, offset: number) => {
  for (const rule of literalEscapes) if (text.startsWith(rule.escaped, offset)) return rule;
  return undefined;
};

/** Encode literal template text for parsing with bare shell parameters preserved. */
export const encodeExpressionLiteral = (text: string): string => {
  let source = "";
  for (let offset = 0; offset < text.length; ) {
    const match = literalEscapes.find(({ opener }) => text.startsWith(opener, offset));
    source += match?.escaped ?? text.charAt(offset);
    offset += match?.opener.length ?? 1;
  }
  return source;
};
