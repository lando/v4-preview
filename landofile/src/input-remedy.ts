import { suggestionForUnknownKey } from "@lando/sdk/schema";

/** How to fix refused command input. Built-in commands, plugin commands, and tooling tasks all use it. */

const LABEL = { flag: "flag", arg: "argument" } as const;

export const inputLabel = (kind: "flag" | "arg"): string => LABEL[kind];

export const unknownInputRemedy = (
  target: string,
  kind: "flag" | "arg",
  /** Undefined when the name could hold a value, as in a short option bundle. */
  field: string | undefined,
  names: ReadonlyArray<string>,
): string => {
  const suggestion = field === undefined ? undefined : suggestionForUnknownKey(field, names);
  if (suggestion !== undefined) return suggestion;
  const remove = `Remove ${field ?? `the unknown ${LABEL[kind]}`}`;
  return names.length === 0
    ? `${remove}. ${target} takes no ${LABEL[kind]}s.`
    : `${remove}, or use one of: ${names.join(", ")}.`;
};

export const inputOptionRemedy = (field: string, value: unknown, options: ReadonlyArray<string>): string => {
  const suggestion = typeof value === "string" ? suggestionForUnknownKey(value, options) : undefined;
  return `${suggestion === undefined ? "" : `${suggestion} `}${field} takes one of: ${options.join(", ")}.`;
};

export const inputTypeRemedy = (field: string, expected: string): string => `Pass ${expected} for ${field}.`;

export const missingInputRemedy = (field: string, options: ReadonlyArray<string> | undefined): string =>
  options === undefined ? `Provide ${field}.` : `Provide ${field}. It takes one of: ${options.join(", ")}.`;
