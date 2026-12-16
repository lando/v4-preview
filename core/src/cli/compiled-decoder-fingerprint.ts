import effectManifest from "effect/package.json" with { type: "json" };

const serializeAstValue = (asts: ReadonlyArray<unknown>): string => {
  const seen = new Map<object, number>();
  const parts: string[] = [`effect@${effectManifest.version}`];

  const serialize = (value: unknown): void => {
    if (value === null) {
      parts.push("null");
      return;
    }
    switch (typeof value) {
      case "string":
        parts.push(`s${JSON.stringify(value)}`);
        return;
      case "number":
        parts.push(`n${Object.is(value, -0) ? "-0" : String(value)}`);
        return;
      case "boolean":
        parts.push(value ? "t" : "f");
        return;
      case "undefined":
        parts.push("u");
        return;
      case "bigint":
        parts.push(`b${value.toString()}`);
        return;
      case "symbol":
        parts.push(`y${JSON.stringify(value.description ?? "")}`);
        return;
      case "function":
        parts.push("fn");
        return;
      case "object": {
        const seenIndex = seen.get(value);
        if (seenIndex !== undefined) {
          parts.push(`@${seenIndex}`);
          return;
        }
        const index = seen.size;
        seen.set(value, index);
        if (Array.isArray(value)) {
          parts.push(`[${index}:`);
          for (const item of value) {
            serialize(item);
            parts.push(",");
          }
          parts.push("]");
          return;
        }
        parts.push(`{${index}:`);
        for (const key of Object.keys(value).sort()) {
          if (key === "annotations") continue;
          parts.push(`${JSON.stringify(key)}:`);
          serialize(Object.getOwnPropertyDescriptor(value, key)?.value);
          parts.push(",");
        }
        parts.push("}");
        return;
      }
    }
  };

  serialize(asts);
  return parts.join("|");
};

/**
 * Fingerprints an ordered array of schema ASTs together with the installed Effect
 * version, ignoring annotations. Generated decoder installation trusts their order,
 * definitions, sharing, and Effect version, so this pin detects a stale module.
 */
export const fingerprintCompiledDecoderAsts = (asts: ReadonlyArray<unknown>): string =>
  Bun.hash(serializeAstValue(asts)).toString(36);
