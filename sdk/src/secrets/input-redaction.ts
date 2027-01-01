import { isSecretInputName, isSecretStructuralName } from "./secret-names.ts";

/** Structural view of an input flag or positional arg declaration that can mark values sensitive. */
export interface SensitiveInputFieldSpec {
  readonly sensitive?: boolean;
}

const collectNestedValues = (value: unknown, into: string[], seen: WeakSet<object>): void => {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.length > 0) into.push(current);
      continue;
    }
    // A numeric PIN is the same secret written without quotes. Booleans are
    // typed facts (`yes: true`), never secret bytes, so they stay out.
    if (typeof current === "number" && Number.isFinite(current)) {
      into.push(String(current));
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const nested = Array.isArray(current) ? current : Object.values(current);
    for (let index = nested.length - 1; index >= 0; index -= 1) pending.push(nested[index]);
  }
};

/**
 * Collect non-empty string values and finite numbers (as decimal text) supplied for inputs that are explicitly marked
 * `sensitive: true` or whose name matches both `isSecretStructuralName`
 * and `isSecretInputName`.
 *
 * Uses structural-name discovery rather than broad substring matching so global
 * registration into `RedactionService` protects credentials such as `apiToken`,
 * `API_KEY`, `password`, and `secret` without over-collecting config selectors
 * such as `defaultSecretStore: "env"` or a count such as `maxTokens`.
 */
export const collectSensitiveInputTokens = (
  values: unknown,
  definitions?: Readonly<Record<string, SensitiveInputFieldSpec | unknown>>,
): ReadonlyArray<string> => {
  if (typeof values !== "object" || values === null || Array.isArray(values)) return [];
  const raw: string[] = [];
  const seen = new WeakSet<object>();
  for (const [name, supplied] of Object.entries(values)) {
    const declaration =
      definitions !== undefined && Object.hasOwn(definitions, name) ? definitions[name] : undefined;
    const explicit =
      typeof declaration === "object" &&
      declaration !== null &&
      Reflect.get(declaration, "sensitive") === true;
    if (!explicit && !(isSecretStructuralName(name) && isSecretInputName(name))) continue;
    collectNestedValues(supplied, raw, seen);
  }
  return [...new Set(raw)];
};
