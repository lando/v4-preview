import { loweredBindingText } from "@lando/sdk/landofile/execution-sites";

const escapeSingle = (value: string): string => value.replaceAll("'", "'\\''");
const escapeDouble = (value: string): string => value.replace(/[\\"$`]/gu, "\\$&");

/**
 * Replace each generated `LANDO_BOUND_VALUE_*` reference a test double observed with its value from
 * the recorded environment, quoted for the reference's position. Callers use it to assert which
 * value reached a step, not the generated reference spelling.
 */
export const expandBoundEnvironment = (
  text: string,
  env: Readonly<Record<string, unknown>> | undefined,
): string => {
  if (env === undefined) return text;
  let expanded = text;
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("LANDO_BOUND_VALUE_") || typeof value !== "string") continue;
    // Replace the double-quoted form first: adjacent authored quotes make it overlap the
    // unquoted reference suffix.
    expanded = expanded
      .replaceAll(loweredBindingText("double", name), () => escapeDouble(value))
      .replaceAll(loweredBindingText("single", name), () => escapeSingle(value))
      .replaceAll(loweredBindingText("unquoted", name), () => `'${escapeSingle(value)}'`);
  }
  return expanded;
};
