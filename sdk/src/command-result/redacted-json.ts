import {
  REDACTED,
  type Redactor,
  type ValueRedactionScope,
  isSecretFieldName,
  redactValueWith,
} from "@lando/sdk/secrets";

const maskedToken = JSON.stringify(REDACTED);

const REDACTION_PASSES = 4;

/** Check both the decoded string and its JSON token. A bounded redactor signals exhaustion with undefined. */
export function redactStableString(text: string, redact: (text: string) => string): string;
export function redactStableString(
  text: string,
  redact: (text: string) => string | undefined,
): string | undefined;
export function redactStableString(
  text: string,
  redact: (text: string) => string | undefined,
): string | undefined {
  let current = text;
  try {
    for (let pass = 0; pass < REDACTION_PASSES; pass++) {
      const redacted = redact(current);
      if (redacted === undefined) return undefined;
      const token = JSON.stringify(redacted);
      const safeToken = redact(token);
      if (safeToken === undefined) return undefined;
      if (token === safeToken) {
        if (redacted === current) return current;
        current = redacted;
      } else {
        const decoded: unknown = JSON.parse(safeToken);
        if (typeof decoded !== "string" || decoded === current) return REDACTED;
        current = decoded;
      }
    }
  } catch {
    return REDACTED;
  }
  return REDACTED;
}

const redactStringToken = (token: string, redactor: Pick<Redactor, "redactString">): string => {
  try {
    const decoded: unknown = JSON.parse(token);
    if (typeof decoded !== "string") return maskedToken;
    return JSON.stringify(redactStableString(decoded, (text) => redactor.redactString(text)));
  } catch {
    return maskedToken;
  }
};

const redactTokens = (json: string, redactor: Pick<Redactor, "redactString">): string => {
  const parts: string[] = [];
  let cursor = 0;
  let remaining = 0;
  while (cursor < json.length) {
    if (json[cursor] !== '"') {
      cursor += 1;
      continue;
    }
    const start = cursor;
    cursor += 1;
    while (cursor < json.length) {
      if (json[cursor] === "\\") cursor += 2;
      else if (json[cursor] === '"') break;
      else cursor += 1;
    }
    if (cursor >= json.length) throw new Error("Expected a complete JSON string token.");
    cursor += 1;
    parts.push(json.slice(remaining, start), redactStringToken(json.slice(start, cursor), redactor));
    remaining = cursor;
  }
  parts.push(json.slice(remaining));
  return parts.join("");
};

// Serialize first to retain JSON's toJSON, omission, and array semantics. Only
// string tokens enter redaction; primitive values and JSON punctuation stay intact.
// The policy path also walks the model, so schema-fixed literals, declared keys,
// and the one secret-named-field rule survive. The no-policy path only sizes
// already-redacted strings (tooling diagnostics), carries no structure, and
// stays token-only.
export const encodeRedactedJson = (
  value: unknown,
  redactor: Pick<Redactor, "redactString">,
  policy?: ValueRedactionScope,
): string => {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("Expected a JSON document.");
  if (policy === undefined) return redactTokens(json, redactor);
  if (!json.includes('"')) return json;
  const redact = (text: string): string => redactStableString(text, (part) => redactor.redactString(part));
  return JSON.stringify(redactValueWith(redact, isSecretFieldName, JSON.parse(json), policy));
};

/** The wire model whose string tokens have already passed the serializer's redaction checks. */
export const canonicalRedactedValue = (
  value: unknown,
  redactor: Pick<Redactor, "redactString">,
  policy: ValueRedactionScope,
): unknown => JSON.parse(encodeRedactedJson(value, redactor, policy));
