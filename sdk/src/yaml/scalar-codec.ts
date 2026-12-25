export class YamlScalarSyntaxError extends Error {
  override readonly name = "YamlScalarSyntaxError";
  constructor(
    message: string,
    readonly offset: number,
    readonly remediation: string,
  ) {
    super(message);
  }
}

export const YAML_ESCAPES: Readonly<Record<string, string>> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
};

const escapeError = (offset: number): YamlScalarSyntaxError =>
  new YamlScalarSyntaxError(
    "Invalid YAML escape or Unicode code point.",
    offset,
    "Write \\\\ for a literal backslash, or use single quotes, which take no escapes.",
  );

export const decodeYamlDoubleQuoted = (body: string): string => {
  let result = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body.charAt(index);
    if (char !== "\\") {
      result += char;
      continue;
    }
    const start = index;
    const escapedChar = body.charAt(++index);
    const width = escapedChar === "x" ? 2 : escapedChar === "u" ? 4 : escapedChar === "U" ? 8 : 0;
    if (width === 0) {
      const decoded = YAML_ESCAPES[escapedChar];
      if (decoded === undefined) throw escapeError(start);
      result += decoded;
      continue;
    }
    const hex = body.slice(index + 1, index + 1 + width);
    if (hex.length !== width || !/^[\da-f]+$/i.test(hex)) throw escapeError(start);
    let code = Number.parseInt(hex, 16);
    index += width;
    if (escapedChar === "u" && code >= 0xd800 && code <= 0xdbff) {
      const pair = body.slice(index + 1, index + 7).match(/^\\u([dD][c-fC-F][\da-fA-F]{2})$/);
      if (pair?.[1] === undefined) throw escapeError(start);
      code = 0x10000 + (code - 0xd800) * 0x400 + Number.parseInt(pair[1], 16) - 0xdc00;
      index += 6;
    }
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw escapeError(start);
    result += String.fromCodePoint(code);
  }
  return result;
};

export const decodeYamlSingleQuoted = (body: string): string => body.replaceAll("''", "'");

export const decodeYamlQuotedScalar = (token: string): string => {
  const malformed = (offset: number): never => {
    throw new YamlScalarSyntaxError(
      "Malformed quoted YAML value.",
      offset,
      "Write one complete quoted scalar with matching delimiters.",
    );
  };
  const quote = token[0];
  if (quote !== '"' && quote !== "'") return malformed(0);
  for (let index = 1; index < token.length; index++) {
    const char = token[index];
    if (quote === '"' && char === "\\") {
      index++;
      continue;
    }
    if (char !== quote) continue;
    if (quote === "'" && token[index + 1] === "'") {
      index++;
      continue;
    }
    if (index !== token.length - 1) return malformed(index + 1);
    const body = token.slice(1, index);
    try {
      return quote === '"' ? decodeYamlDoubleQuoted(body) : decodeYamlSingleQuoted(body);
    } catch (error) {
      if (!(error instanceof YamlScalarSyntaxError)) throw error;
      throw new YamlScalarSyntaxError(error.message, error.offset + 1, error.remediation);
    }
  }
  return malformed(token.length);
};

export type YamlPlainValue = null | boolean | number | string;

// YAML 1.2.2 section 10.3.2: how the core schema resolves a plain scalar.
const resolveYamlCoreScalar = (text: string): YamlPlainValue => {
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^(?:[-+]?(?:\.\d+|\d+(?:\.\d*)?)(?:[eE][-+]?\d+)?|0o[0-7]+|0x[\dA-Fa-f]+)$/.test(text))
    return Number(text);
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(text))
    return text.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (/^\.(?:nan|NaN|NAN)$/.test(text)) return Number.NaN;
  return text;
};

const CORE_TYPES = {
  null: { name: "null", fix: "Write null for a null value" },
  boolean: { name: "a boolean", fix: "Write true or false for a boolean" },
  number: { name: "a number", fix: "Write the number as a plain decimal" },
} as const;

const coreType = (value: null | boolean | number) =>
  CORE_TYPES[value === null ? "null" : typeof value === "boolean" ? "boolean" : "number"];

export const resolveYamlPlainScalar = (text: string): YamlPlainValue => {
  const value = resolveYamlCoreScalar(text);
  if (typeof value === "string") return value;
  const canonical = typeof value === "number" ? /^-?\d+(?:\.\d+)?$/.test(text) : text === String(value);
  if (!canonical) {
    const { name, fix } = coreType(value);
    throw new YamlScalarSyntaxError(
      `YAML reads this unquoted value as ${name}.`,
      0,
      `${fix}, or quote the value to keep it as text.`,
    );
  }
  if (typeof value === "number" && !Number.isFinite(value))
    throw new YamlScalarSyntaxError(
      "YAML decimal exceeds the finite number range.",
      0,
      "Use a smaller decimal or quote the value as a string.",
    );
  return value;
};

/** Mapping keys are always text, so a plain key is refused where YAML would read it as other text. */
export const resolveYamlPlainKey = (text: string): string => {
  const value = resolveYamlCoreScalar(text);
  if (typeof value === "string" || String(value) === text) return text;
  throw new YamlScalarSyntaxError(
    `YAML reads this unquoted key as ${coreType(value).name} and changes its spelling.`,
    0,
    "Quote the key to keep it as written.",
  );
};

export interface YamlPlainScalarProblem {
  readonly offset: number;
  readonly message: string;
  readonly remediation: string;
}

export const plainYamlScalarProblem = (
  text: string,
  context: "block" | "flow",
): YamlPlainScalarProblem | undefined => {
  const problem = (offset: number, message: string): YamlPlainScalarProblem => ({
    offset,
    message,
    remediation: "Quote the whole value to read it as a string.",
  });
  if (/^-(?:[ \t]|$)/.test(text))
    return problem(0, "YAML reads this indicator as a sequence entry, not a plain scalar.");
  if (/^[?:](?:[ \t]|$)/.test(text))
    return problem(0, "YAML reads this as a mapping indicator, not a plain scalar.");
  if (/^[&*!]/.test(text))
    return problem(0, "YAML reads this leading character as an anchor, alias, or tag, not a plain scalar.");
  if (/^[@`]/.test(text)) return problem(0, "This leading character is reserved by YAML.");
  if (text.startsWith("%"))
    return problem(0, "YAML reserves this leading character as a directive indicator.");
  if (text.startsWith("#")) return problem(0, "YAML reads this leading character as a comment.");
  if (/^[|>]/.test(text))
    return problem(0, "YAML reads this as a block scalar indicator, not a plain scalar.");
  if (/^[,\]}]/.test(text)) return problem(0, "YAML reads this leading character as flow punctuation.");
  const mappingOffset = text.search(/:(?:[ \t]|$)/);
  const flowOffset = context === "flow" ? text.search(/[,[\]{}]/) : -1;
  if (flowOffset >= 0 && (mappingOffset < 0 || flowOffset < mappingOffset))
    return problem(flowOffset, "YAML does not allow flow punctuation inside a plain flow scalar.");
  if (mappingOffset >= 0)
    return problem(mappingOffset, "YAML reads this colon as a nested mapping indicator, not a plain scalar.");
  return undefined;
};

// Plugin authors compile the SDK with an ES2022 lib, which has no String#isWellFormed/toWellFormed.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

export const isWellFormedUtf16 = (text: string): boolean => !LONE_SURROGATE.test(text);

export const toWellFormedUtf16 = (text: string): string =>
  text.replace(new RegExp(LONE_SURROGATE.source, "gu"), "\uFFFD");

export const decimalNumberText = (value: number): string => {
  if (!Number.isFinite(value)) throw new RangeError("YAML numbers must be finite.");
  if (Object.is(value, -0)) return "-0";
  const [mantissa = "", exponent] = String(value).split("e");
  if (exponent === undefined) return mantissa;
  const unsigned = mantissa.replace("-", "");
  const digits = unsigned.replace(".", "");
  const point = (unsigned.indexOf(".") === -1 ? unsigned.length : unsigned.indexOf(".")) + Number(exponent);
  const sign = value < 0 ? "-" : "";
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + "0".repeat(point - digits.length);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

// Runtime text normalizes negative zero; authored YAML preserves it.
export const numberText = (value: number): string =>
  Number.isFinite(value) ? decimalNumberText(value === 0 ? 0 : value) : String(value);
