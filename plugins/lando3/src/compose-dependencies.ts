import { isPlainRecord, mergeValues } from "@lando/sdk/landofile";
import { ServiceConfig } from "@lando/sdk/schema";

export const shortComposeDependency = (resetsRequired: boolean) => ({
  condition: "service_started",
  ...(resetsRequired ? { required: true } : {}),
});

const asDependencyMap = (value: unknown, held?: Readonly<Record<string, unknown>>) =>
  Array.isArray(value) && value.every((name: unknown): name is string => typeof name === "string")
    ? Object.fromEntries(
        value.map((name) => {
          const previous = held?.[name];
          return [name, shortComposeDependency(isPlainRecord(previous) && previous.required === false)];
        }),
      )
    : value;

/** Compose's defaults apply to a short entry before it merges with a long entry. */
export const mergeMixedComposeDependencies = (held: unknown, next: unknown): unknown => {
  if (!((Array.isArray(held) && isPlainRecord(next)) || (isPlainRecord(held) && Array.isArray(next))))
    return undefined;
  const merged = mergeValues(
    ServiceConfig,
    { depends_on: asDependencyMap(held) },
    { depends_on: asDependencyMap(next, isPlainRecord(held) ? held : undefined) },
  );
  return isPlainRecord(merged) ? merged.depends_on : undefined;
};
