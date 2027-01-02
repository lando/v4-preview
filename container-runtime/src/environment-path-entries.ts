import type { ServicePlan } from "@lando/sdk/schema";
import { Schema } from "effect";

/**
 * Directories a service adds at the end of colon-separated path variables, by variable name. The
 * rest of the list is the planned value or, when the plan sets none, the image's own, which is
 * known only when the container is created.
 */
export const ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY = "@lando/core/environment-path-entries";

export const EnvironmentPathEntries = Schema.Record(Schema.String, Schema.String);

type PathEntriesService = Pick<ServicePlan, "environment" | "extensions">;

export const environmentPathEntries = ({
  extensions,
}: Pick<ServicePlan, "extensions">): typeof EnvironmentPathEntries.Type | undefined => {
  const entries = extensions[ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY];
  return Schema.is(EnvironmentPathEntries)(entries) ? entries : undefined;
};

/** The variables whose list starts from the image's value, because the plan sets none. */
export const imagePathVariables = (service: PathEntriesService): ReadonlyArray<string> =>
  Object.keys(environmentPathEntries(service) ?? {}).filter(
    (name) => !Object.hasOwn(service.environment, name),
  );

/** An unset list becomes an empty entry, which means the program's built-in path. An empty one names nothing. */
const withEntry = (list: string | undefined, entry: string): string => {
  if (list === "") return entry;
  const entries = (list ?? "").split(":");
  return entries.some((existing) => existing.replace(/\/+$/u, "") === entry)
    ? entries.join(":")
    : [...entries, entry].join(":");
};

const imageValue = (environment: ReadonlyArray<string>, name: string): string | undefined =>
  environment.find((variable) => variable.startsWith(`${name}=`))?.slice(name.length + 1);

/** The variables the container is created with, given the image's own `NAME=value` entries. */
export const withPathEntries = (
  service: Pick<ServicePlan, "extensions">,
  environment: Readonly<Record<string, string>>,
  imageEnvironment: ReadonlyArray<string> = [],
): Readonly<Record<string, string>> => ({
  ...environment,
  ...Object.fromEntries(
    Object.entries(environmentPathEntries(service) ?? {}).map(([name, entry]) => [
      name,
      withEntry(environment[name] ?? imageValue(imageEnvironment, name), entry),
    ]),
  ),
});
