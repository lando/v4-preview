import { isTokenCountField } from "./secret-code.ts";
import { isSecretStructuralName } from "./secret-names.ts";

/** Structural view of an input flag or positional arg declaration that can mark values sensitive. */
export interface SensitiveInputFieldSpec {
  readonly sensitive?: boolean;
}

const collectNestedStrings = (value: unknown, into: string[], seen: WeakSet<object>): void => {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.length > 0) into.push(current);
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const nested = Array.isArray(current) ? current : Object.values(current);
    for (let index = nested.length - 1; index >= 0; index -= 1) pending.push(nested[index]);
  }
};

/**
 * Collect non-empty string values supplied for inputs that are explicitly marked
 * `sensitive: true` or whose name matches `isSecretStructuralName`.
 *
 * Uses structural-name discovery rather than broad substring matching so global
 * registration into `RedactionService` protects credentials such as `apiToken`,
 * `API_KEY`, `password`, and `secret` without over-collecting config selectors
 * such as `defaultSecretStore: "env"` or a count such as `maxTokens: "4096"`.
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
    if (!explicit && (!isSecretStructuralName(name) || isTokenCountField(name, supplied))) continue;
    collectNestedStrings(supplied, raw, seen);
  }
  return [...new Set(raw)];
};
