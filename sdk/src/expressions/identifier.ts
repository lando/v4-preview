const IDENTIFIER_START = /^[A-Za-z_]$/u;
const IDENTIFIER_PART = /^[A-Za-z0-9_]$/u;

export const isIdentifierStart = (char: string | undefined): boolean =>
  char !== undefined && IDENTIFIER_START.test(char);
export const isIdentifierPart = (char: string | undefined): boolean =>
  char !== undefined && IDENTIFIER_PART.test(char);

export const isExpressionIdentifier = (key: string): boolean =>
  isIdentifierStart(key[0]) && [...key.slice(1)].every(isIdentifierPart);
