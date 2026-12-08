import { decimalNumberText } from "../yaml/scalar-codec.ts";
import type { SettingsDialect, SettingsProblem, SettingsScalar, SettingsValueText } from "./render.ts";

// ==== PHP INI dialect =========================================================
// Spelling rules for php.ini drop-ins. Every string reads back through PHP's INI
// parser as exactly the authored text, except an `error_reporting` constant
// expression, which PHP evaluates.

/** A php.ini directive name: dotted segments of letters, digits, `_`, and `-`. */
export const INI_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u;

// PHP's INI parser reads these words, in any case, as booleans or null.
const RESERVED_WORD = /^(?:on|off|yes|no|true|false|none|null)$/iu;
// Unquoted text PHP keeps as written: no quotes, operators, `$`, `;`, `=`, or spaces.
const BARE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
// PHP replaces an unquoted name of a defined constant with the constant's value, and
// extensions define mixed-case names (CURL_SSLVERSION_TLSv1_2), so any identifier is quoted.
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const INTEGER = /^-?[0-9]+$/u;
const EXPRESSION_DIRECTIVES: ReadonlySet<string> = new Set(["error_reporting"]);
const REPEATABLE_DIRECTIVES: ReadonlySet<string> = new Set(["extension", "zend_extension"]);

const text = (value: string): SettingsValueText => ({ _tag: "Text", text: value });
const problem = (value: SettingsProblem): SettingsValueText => ({ _tag: "Problem", problem: value });

/** Operator characters stand for themselves; constants and integers become `operand`. */
const expressionTokens = (value: string): ReadonlyArray<string> | undefined => {
  const tokens: string[] = [];
  const pattern = /\s*(?:([A-Z_][A-Z0-9_]*|[0-9]+)|([|&^~!()]))\s*/uy;
  while (pattern.lastIndex < value.length) {
    const match = pattern.exec(value);
    if (match === null) return undefined;
    const [, operand, operator] = match;
    tokens.push(operand === undefined ? (operator ?? "") : "operand");
  }
  return tokens;
};

/** Whether `value` is a constant expression PHP's INI grammar accepts, naming at least one constant. */
const isConstantExpression = (value: string): boolean => {
  if (!/[A-Z_]/u.test(value)) return false;
  const tokens = expressionTokens(value);
  if (tokens === undefined || tokens.length === 0) return false;
  let position = 0;
  const unary = (): boolean => {
    const token = tokens[position++];
    switch (token) {
      case "~":
      case "!":
        return unary();
      case "(":
        return expression() && tokens[position++] === ")";
      case "operand":
        return true;
      default:
        return false;
    }
  };
  const expression = (): boolean => {
    if (!unary()) return false;
    while (tokens[position] === "|" || tokens[position] === "&" || tokens[position] === "^") {
      position++;
      if (!unary()) return false;
    }
    return true;
  };
  return expression() && position === tokens.length;
};

const stringText = (key: string, value: string): SettingsValueText => {
  if (EXPRESSION_DIRECTIVES.has(key)) {
    if (INTEGER.test(value) || isConstantExpression(value)) return text(value.trim());
    return problem({
      reason: "settings.value",
      message: `${key} takes an integer or a constant expression such as E_ALL & ~E_DEPRECATED.`,
      suggestion: `Write ${key} with constant names, integers, parentheses, and | & ^ ~ ! only.`,
    });
  }
  if (BARE.test(value) && !RESERVED_WORD.test(value) && !IDENTIFIER.test(value)) return text(value);
  // Single quotes are raw in PHP INI: no escapes and no ${...} interpolation.
  if (!value.includes("'")) return text(`'${value}'`);
  // Double quotes interpolate ${...}, so they are safe only without it.
  if (!value.includes("${")) return text(`"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`);
  return problem({
    reason: "settings.unrepresentable",
    message: `PHP INI cannot hold this ${key} value literally: it contains both a single quote and \${, which double quotes would expand.`,
    suggestion: "Remove the single quote or the ${ sequence from the value.",
  });
};

const scalarText = (key: string, value: SettingsScalar): SettingsValueText => {
  switch (typeof value) {
    case "boolean":
      return text(value ? "On" : "Off");
    case "number":
      if (!Number.isFinite(value))
        return problem({ reason: "settings.value", message: `${key} must be a finite number.` });
      return text(decimalNumberText(value === 0 ? 0 : value));
    case "string":
      return stringText(key, value);
    default:
      return value satisfies never;
  }
};

export const phpIniDialect: SettingsDialect = {
  id: "php-ini",
  commentPrefix: ";",
  keyProblem: (key) => {
    if (!INI_KEY_PATTERN.test(key))
      return {
        reason: "settings.key",
        message: `${JSON.stringify(key)} is not a php.ini directive name.`,
        suggestion:
          "Use the directive name exactly as php.ini spells it: letters, digits, _ and -, with dots between segments, such as date.timezone.",
      };
    if (RESERVED_WORD.test(key))
      return {
        reason: "settings.key",
        message: `${key} is a word PHP's INI parser reserves, so it cannot be a directive name.`,
      };
    return undefined;
  },
  repeatable: (key) => REPEATABLE_DIRECTIVES.has(key),
  value: scalarText,
  line: (key, valueText) => `${key} = ${valueText}`,
};
