import { isWholeReference } from "./env-placeholder.ts";
import { inlineMountContentMask } from "./inline-content.ts";
import { isPublicDefaultCredential } from "./public-default-credentials.ts";
import { REDACTED } from "./redactor.ts";
import { isReadableTokenCount } from "./secret-code.ts";

/**
 * Structural knowledge about a runtime value that a schema-backed caller can
 * supply to keep values the schema fixes to finite literals. A scope is
 * value-driven: `child` receives the object being walked so
 * a union can narrow on that value's own discriminant properties.
 */
export interface ValueRedactionScope {
  /** True when the schema declares `key`; any other key is redacted like a value. */
  readonly keyIsDeclared: (key: string, value: object) => boolean;
  readonly child: (key: string, value: object) => ValueRedactionScope | undefined;
  readonly element: (index: number, length: number) => ValueRedactionScope | undefined;
  readonly stringIsExempt: (value: string) => boolean;
  /** True when every live string candidate marks this position for known secrets only. */
  readonly masksKnownSecretsOnly?: (() => boolean) | undefined;
  /**
   * True when `key` is a name the user chose (a service, a task, a package) and
   * not a field name, so the secret-name rule does not judge it. False for a
   * scalar the schema does not accept there.
   */
  readonly keyIsName?: ((key: string, value: object, field: unknown) => boolean) | undefined;
  /**
   * True when every live schema candidate at this position that accepts the
   * value is a concrete number schema or a matching numeric literal. A number
   * is data under a secret-named key unless the schema types this position as
   * a number; an Unknown/Any/opaque candidate never proves that.
   */
  readonly numberIsExempt?: ((value: number) => boolean) | undefined;
  /**
   * True when the schema accepts free text at this position, so a number is that
   * text written without quotes and is masked when its spelling would be.
   */
  readonly takesText?: (() => boolean) | undefined;
  /**
   * True when every live schema candidate at this position that accepts the
   * value's JSON kind is annotated as holding no credential bytes: a published
   * reference descriptor, a declared name/path/id, or a Lando-authored
   * diagnostic field. Only such a position keeps the ordinary rules under a
   * secret-named key.
   */
  readonly holdsNoCredential?: ((value: unknown) => boolean) | undefined;
}

/** Below a scope, a position the schema cannot describe redacts every key and string. */
const OPAQUE_SCOPE: ValueRedactionScope = {
  keyIsDeclared: () => false,
  child: () => OPAQUE_SCOPE,
  element: () => OPAQUE_SCOPE,
  stringIsExempt: () => false,
};

/**
 * `Array.isArray` and `instanceof` run proxy traps, and a revoked proxy throws.
 * Exotic input must fail closed instead of throwing, so an unreadable value is
 * reported as `undefined` and classified as `[redacted]`.
 */
const safeIsArray = (value: object): boolean | undefined => {
  try {
    return Array.isArray(value);
  } catch {
    return undefined;
  }
};

const safeIsError = (value: object): boolean => {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
};

/** A schema-annotated position never carries credential bytes; an unreadable scope proves nothing. */
const isProvenHarmless = (scope: ValueRedactionScope | undefined, value: unknown): boolean => {
  try {
    return scope?.holdsNoCredential?.(value) === true;
  } catch {
    return false;
  }
};

/**
 * True when a field's secret-looking name does not put its value under {@link redactSecretField}: the name counts
 * tokens beside a count, or the user chose it to name something. Both walkers decide it here.
 *
 * With it, the rules for a number are, in order:
 * 1. Under a secret-looking name without this exemption, or anywhere inside such a field, the number stays only
 *    where the schema accepts a number and no free text. Anywhere else it is `[redacted]`.
 * 2. Any other number is ordinary. Where the schema accepts free text it is text written without quotes, so it is
 *    masked when its spelling is ({@link redactNumber}). Anywhere else it stays as written.
 *
 * A count whose spelling is masked, such as a registered number, has no exemption, so rule 1 judges it.
 */
export const isExemptSecretName = (
  redactString: (text: string) => string,
  key: string,
  field: unknown,
  parent: object,
  scope: ValueRedactionScope | undefined,
): boolean =>
  isReadableTokenCount(key, field, redactString) || scope?.keyIsName?.(key, parent, field) === true;

/** What the secret-named-field rule does with one value. */
export type SecretFieldRedaction =
  /** Keep the value's own shape and apply the ordinary rules. */
  | { readonly kind: "ordinary" }
  /** Keep the value's own shape and apply this rule at every position. */
  | { readonly kind: "secret" }
  /** Replace the whole value with exact text. */
  | { readonly kind: "replace"; readonly text: string };

/**
 * The one secret-named-field rule. Both the value walker and the MCP bounded
 * serializer classify a field through this function, so a structured result and
 * its machine envelope mask the same bytes.
 *
 * A value the schema fixes to a finite literal describes the schema, not the
 * user, so it survives. A number survives only when the schema types this
 * position as a number, because masking it would turn a typed number into a
 * string and break schema decoding; without that proof it is data. Mask a
 * published development default whole if any of its bytes need redaction.
 * A string that is wholly one reference names a secret instead of holding one,
 * so it keeps the ordinary rules and only a registered value masks it.
 * Everything else is masked unless the schema proves the position holds no
 * credential bytes (`{_tag: "SecretRef", ...}`) or declares or indexes every
 * own key of the value.
 */
export const redactSecretField = (
  redactString: (text: string) => string,
  value: unknown,
  scope?: ValueRedactionScope,
): SecretFieldRedaction => {
  if (value === null || value === undefined || typeof value === "boolean") return { kind: "ordinary" };
  if (typeof value !== "object") {
    // A schema-annotated position holds no credential bytes, so it keeps the
    // ordinary rules; ordinary string redaction still masks registered values
    // and patterns.
    if (isProvenHarmless(scope, value)) return { kind: "ordinary" };
    if (typeof value === "string") {
      if (value.length === 0 || scope?.stringIsExempt(value) === true || isWholeReference(value))
        return { kind: "ordinary" };
      if (isPublicDefaultCredential(value) && redactString(value) === value)
        return { kind: "replace", text: value };
      return { kind: "replace", text: REDACTED };
    }
    if (typeof value === "number")
      return scope?.numberIsExempt?.(value) === true
        ? { kind: "ordinary" }
        : { kind: "replace", text: REDACTED };
    return { kind: "replace", text: REDACTED };
  }
  // A revoked proxy throws from `Array.isArray` and `instanceof`; fail closed.
  const array = safeIsArray(value);
  if (array === undefined) return { kind: "replace", text: REDACTED };
  // Error loses the structured shape it would only carry as free text.
  if (safeIsError(value)) return { kind: "replace", text: REDACTED };
  if (isProvenHarmless(scope, value)) return { kind: "ordinary" };
  if (array) return { kind: "secret" };
  // A missing or opaque scope never proves a key name harmless.
  if (scope === undefined || scope === OPAQUE_SCOPE) return { kind: "replace", text: REDACTED };
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return { kind: "replace", text: REDACTED };
  }
  for (const key of keys) {
    try {
      if (!scope.keyIsDeclared(key, value) && scope.child(key, value) === undefined)
        return { kind: "replace", text: REDACTED };
    } catch {
      return { kind: "replace", text: REDACTED };
    }
  }
  return { kind: "secret" };
};

/** The mask for a number that is text written without quotes, or the number when nothing in it is masked. */
export const redactNumber = (
  redactString: (text: string) => string,
  value: number,
  scope?: ValueRedactionScope,
): number | string => {
  if (scope?.takesText?.() !== true) return value;
  const text = redactString(String(value));
  return text === String(value) ? value : text;
};

/**
 * Which rule a position is walked under. A secret-keyed field keeps only the
 * structure `redactSecretField` proved harmless, so the same object visited
 * under a public key and then a secret key cannot reuse the public result.
 */
type TraversalMode = "ordinary" | "secret" | "under-secret";

/** Read one string part of an exotic value; a throwing or non-string read fails closed. */
const readStringPart = (read: () => unknown): string => {
  try {
    const part = read();
    return typeof part === "string" ? part : REDACTED;
  } catch {
    return REDACTED;
  }
};

/**
 * Choose a collision-free output key for an object property during redaction.
 * Declared keys and keys unchanged by redaction keep their exact names; a key
 * rewritten by redaction takes `candidate` unless an emitted or retained
 * sibling key already claims it, in which case it tries suffix and prefix
 * disambiguators starting at 2. When `redactKey` is supplied, every candidate
 * is passed through `redactKey` and verified as a fixpoint
 * (`redactKey(k) === k`) so disambiguation never leaks a secret and stays
 * idempotent on re-redaction; if `redactKey` collapses every template to a
 * single constant, it fails closed to `candidate`.
 */
export const resolveRedactedObjectKey = (
  candidate: string,
  originalKey: string,
  isDeclared: boolean,
  usedKeys: ReadonlySet<string>,
  reservedKeys?: ReadonlySet<string>,
  redactKey?: (text: string) => string,
): string => {
  if (isDeclared || candidate === originalKey) {
    if (!usedKeys.has(candidate)) return candidate;
  } else if (!usedKeys.has(candidate) && reservedKeys?.has(candidate) !== true) {
    return candidate;
  }
  if (redactKey === undefined) {
    for (let suffix = 2; ; suffix += 1) {
      const disambiguated = `${candidate} (${suffix})`;
      if (!usedKeys.has(disambiguated) && reservedKeys?.has(disambiguated) !== true) {
        return disambiguated;
      }
    }
  }
  const templates: ReadonlyArray<(suffix: number) => string> = [
    (suffix) => `${candidate} (${suffix})`,
    (suffix) => `${candidate} ${suffix}`,
    (suffix) => `(${suffix}) ${candidate}`,
    (suffix) => `${suffix} ${candidate}`,
    (suffix) => `${REDACTED} (${suffix})`,
    (suffix) => `${REDACTED} ${suffix}`,
  ];
  const maxStagnant = 10;
  for (const template of templates) {
    const seen = new Set<string>();
    let stagnant = 0;
    for (let suffix = 2; stagnant < maxStagnant; suffix += 1) {
      const disambiguated = redactKey(template(suffix));
      if (seen.has(disambiguated)) {
        stagnant += 1;
        continue;
      }
      seen.add(disambiguated);
      stagnant = 0;
      if (
        !usedKeys.has(disambiguated) &&
        reservedKeys?.has(disambiguated) !== true &&
        redactKey(disambiguated) === disambiguated
      ) {
        return disambiguated;
      }
    }
  }
  return candidate;
};

export const redactValueWith = (
  redactString: (text: string) => string,
  isSecretKey: (key: string) => boolean,
  value: unknown,
  scope?: ValueRedactionScope,
  redactKnown?: (text: string) => string,
): unknown => {
  const stack = new WeakSet<object>();
  const memo = new WeakMap<object, Map<ValueRedactionScope | undefined, Map<TraversalMode, unknown>>>();

  const visit = (
    current: unknown,
    currentScope: ValueRedactionScope | undefined,
    mode: TraversalMode,
  ): unknown => {
    if (mode !== "secret") return walk(current, currentScope, mode);
    const decision = redactSecretField(redactString, current, currentScope);
    if (decision.kind === "replace") return decision.text;
    return walk(current, currentScope, decision.kind === "ordinary" ? "under-secret" : "secret");
  };

  const walk = (
    current: unknown,
    currentScope: ValueRedactionScope | undefined,
    mode: TraversalMode,
  ): unknown => {
    if (current === null || current === undefined) return current;
    if (typeof current === "string") {
      if (currentScope?.stringIsExempt(current) === true) return current;
      const redacted = redactString(current);
      // Few strings change, so only those pay for the schema question.
      return redacted !== current &&
        mode === "ordinary" &&
        redactKnown !== undefined &&
        currentScope?.masksKnownSecretsOnly?.() === true
        ? redactKnown(current)
        : redacted;
    }
    if (typeof current === "number") return redactNumber(redactString, current, currentScope);
    if (typeof current !== "object") return current;
    // A revoked proxy throws from `Array.isArray` and `instanceof`, and a proxy
    // may throw from a prototype trap; exotic input fails closed.
    let items: readonly unknown[] | undefined;
    let error: Error | undefined;
    try {
      if (Array.isArray(current)) items = current;
      else if (current instanceof Error) error = current;
    } catch {
      return REDACTED;
    }
    const cached = memo.get(current)?.get(currentScope);
    if (cached?.has(mode) === true) return cached.get(mode);
    if (stack.has(current)) return "[circular]";
    stack.add(current);

    let result: unknown;
    if (items !== undefined) {
      const length = items.length;
      const visited: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        // An element getter may throw; one exotic element fails closed without
        // taking the whole detail (or the redactor) down with it.
        let item: unknown;
        try {
          item = items[index];
        } catch {
          item = REDACTED;
        }
        visited.push(
          visit(item, currentScope && (currentScope.element(index, length) ?? OPAQUE_SCOPE), mode),
        );
      }
      result = visited;
    } else if (error !== undefined) {
      result = {
        name: readStringPart(() => error.name),
        message: redactString(readStringPart(() => error.message)),
      };
    } else {
      let keys: string[];
      try {
        keys = Object.keys(current);
      } catch {
        result = REDACTED;
        stack.delete(current);
        memo.set(current, new Map([[currentScope, new Map([[mode, result]])]]));
        return result;
      }
      const output: Record<string, unknown> = Object.create(null);
      let usedKeys: Set<string> | undefined;
      let retainedKeys: Set<string> | undefined;
      for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
        const key = keys[keyIndex];
        if (key === undefined) continue;
        let childScope: ValueRedactionScope | undefined;
        let isDeclared = false;
        let outputKey = key;
        if (currentScope !== undefined) {
          try {
            childScope = currentScope.child(key, current) ?? OPAQUE_SCOPE;
            isDeclared = currentScope.keyIsDeclared(key, current);
            if (!isDeclared) outputKey = redactString(key);
          } catch {
            childScope = OPAQUE_SCOPE;
            outputKey = redactString(key);
          }
        }
        if (outputKey !== key || Object.hasOwn(output, outputKey) || usedKeys !== undefined) {
          if (usedKeys === undefined) {
            usedKeys = new Set(Object.keys(output));
            retainedKeys = new Set<string>();
            for (let laterIndex = keyIndex + 1; laterIndex < keys.length; laterIndex += 1) {
              const laterKey = keys[laterIndex];
              if (laterKey === undefined) continue;
              if (currentScope === undefined) {
                retainedKeys.add(laterKey);
                continue;
              }
              try {
                if (currentScope.keyIsDeclared(laterKey, current) || redactString(laterKey) === laterKey) {
                  retainedKeys.add(laterKey);
                }
              } catch {
                if (redactString(laterKey) === laterKey) retainedKeys.add(laterKey);
              }
            }
          }
          outputKey = resolveRedactedObjectKey(
            outputKey,
            key,
            isDeclared,
            usedKeys,
            retainedKeys,
            redactString,
          );
          usedKeys.add(outputKey);
        }
        const inlineMask = inlineMountContentMask(current, key);
        if (inlineMask !== undefined) {
          output[outputKey] = inlineMask;
          continue;
        }
        try {
          const field = Reflect.get(current, key);
          // Re-encoding sees the projected key, not the original.
          const fieldMode =
            mode === "secret" ||
            ((isSecretKey(key) || isSecretKey(outputKey)) &&
              !isExemptSecretName(redactString, key, field, current, currentScope))
              ? "secret"
              : mode;
          output[outputKey] = visit(field, childScope, fieldMode);
        } catch {
          output[outputKey] = REDACTED;
        }
      }
      result = output;
    }
    stack.delete(current);
    let byScope = memo.get(current);
    if (byScope === undefined) {
      byScope = new Map();
      memo.set(current, byScope);
    }
    let byMode = byScope.get(currentScope);
    if (byMode === undefined) {
      byMode = new Map();
      byScope.set(currentScope, byMode);
    }
    byMode.set(mode, result);
    return result;
  };

  return visit(value, scope, "ordinary");
};
