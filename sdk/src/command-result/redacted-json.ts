import {
  REDACTED,
  type Redactor,
  type ValueRedactionScope,
  isSecretFieldName,
  redactValueWith,
} from "@lando/sdk/secrets";

const maskedToken = JSON.stringify(REDACTED);

/** A redactor that throws must not leak its input, so the whole string is masked instead. */
const redactOrMask = (text: string, redact: (text: string) => string): string => {
  try {
    return redact(text);
  } catch {
    return REDACTED;
  }
};

const redactStringToken = (token: string, redactString: Redactor["redactString"]): string => {
  try {
    const decoded: unknown = JSON.parse(token);
    if (typeof decoded !== "string") return maskedToken;
    return JSON.stringify(redactString(decoded));
  } catch {
    return maskedToken;
  }
};

const redactTokens = (json: string, redactString: Redactor["redactString"]): string => {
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
    parts.push(json.slice(remaining, start), redactStringToken(json.slice(start, cursor), redactString));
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
  redactor: Pick<Redactor, "redactString" | "redactKnown">,
  policy?: ValueRedactionScope,
): string => {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("Expected a JSON document.");
  const redactString = (text: string): string => redactor.redactString(text);
  if (policy === undefined) return redactTokens(json, redactString);
  if (!json.includes('"')) return json;
  const redact = (text: string): string => redactOrMask(text, redactString);
  const { redactKnown } = redactor;
  const known = redactKnown === undefined ? undefined : (text: string) => redactOrMask(text, redactKnown);
  return JSON.stringify(redactValueWith(redact, isSecretFieldName, JSON.parse(json), policy, known));
};

/** The wire model whose decoded strings the serializer has already redacted. */
export const canonicalRedactedValue = (
  value: unknown,
  redactor: Pick<Redactor, "redactString" | "redactKnown">,
  policy: ValueRedactionScope,
): unknown => JSON.parse(encodeRedactedJson(value, redactor, policy));
