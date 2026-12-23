/**
 * Copy and deeply freeze arrays and plain objects without mutating or freezing
 * caller-owned inputs. Non-plain values (Effect Duration, Option, Redacted,
 * functions, class instances) pass through by reference, unfrozen.
 */
const freezePlain = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map(freezePlain));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  // fromEntries defines own properties, so a `__proto__` key stays plain data.
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, freezePlain(entry)])),
  );
};

export const freezeAppFeatureValue = <T>(value: T): T => freezePlain(value) as T;
