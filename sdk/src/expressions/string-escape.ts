interface DecodedEscape {
  readonly value: string;
  readonly width: number;
}

/** `body` starts just after the backslash, and includes up to five characters. */
export const decodeExpressionEscape = (body: string, quote: '"' | "'"): DecodedEscape | undefined => {
  if (body.startsWith("'") && quote === "'") return { value: "'", width: 1 };
  const jsonEscape = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/.exec(body)?.[0];
  if (jsonEscape === undefined) return undefined;
  const value: string = JSON.parse(`"\\${jsonEscape}"`);
  return { value, width: jsonEscape.length };
};
