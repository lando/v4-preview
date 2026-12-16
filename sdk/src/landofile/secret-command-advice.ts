import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";
import { executionSiteAt } from "./execution-sites.ts";
import { secretCommandBinding } from "./secret-binding-sites.ts";

type ConfigPath = readonly (string | number)[];

const list = (values: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(values);

const usableName = (candidate: unknown): candidate is string =>
  typeof candidate === "string" &&
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate) &&
  candidate !== "LANDO" &&
  candidate !== "__proto__" &&
  !candidate.startsWith("LANDO_");

/**
 * One environment variable name per distinct secret reference for binding advice: the preferred
 * name for the first reference that can take it, else the reference itself, else `SECRET`,
 * `SECRET_2`, and so on. Never `LANDO` or `LANDO_*`.
 */
export const secretVariableNames = (
  references: readonly string[],
  preferred?: unknown,
): ReadonlyMap<string, string> => {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const reference of new Set(references)) {
    let name = [preferred, reference].find(
      (candidate): candidate is string => usableName(candidate) && !used.has(candidate),
    );
    if (name === undefined) {
      let index = 1;
      while (used.has(index === 1 ? "SECRET" : `SECRET_${index}`)) index++;
      name = index === 1 ? "SECRET" : `SECRET_${index}`;
    }
    names.set(reference, name);
    used.add(name);
  }
  return names;
};

/**
 * How to bind the `${secret:...}` references in the command text at a lowered command site through
 * the env that reaches that command. Undefined when `path` is not a lowered command site.
 */
export const secretCommandAdvice = (path: ConfigPath, references: readonly string[]): string | undefined => {
  const command = secretCommandBinding(path);
  const match = executionSiteAt(path);
  if (command === undefined || match === undefined) return undefined;
  const names = [...secretVariableNames(references).values()];
  const bindings = list(names.map((name) => `${formatValidationIssuePath(command.env)}.${name}`));
  const shell = list(names.map((name) => `$${name}`));
  const label = names.length > 1 ? "references" : "reference";
  const binding = `\${secret:...} ${label}`;
  switch (match.site) {
    case "tooling-var":
      return `Set ${bindings} to the ${binding} and write ${shell} in the var command. The var command does not receive the task's env. Set sensitive: true on the var when its output is secret.`;
    case "tooling-task":
      return `Use the object form: set tooling.${String(path[1])}.cmd to this command with ${shell} in place of the ${label}, and ${bindings} to the ${binding}. The shell reads it when the task runs.`;
    case "event-step": {
      const event = formatValidationIssuePath(["events", String(path[1]), Number(path[2])]);
      if (command.objectForm)
        return `Use the object form: set ${event}.cmd to this command with ${shell} in place of the ${label}, and ${bindings} to the ${binding}. The shell reads it when the step runs.`;
      return `Set ${bindings} to the ${binding} and write ${shell} in the step's ${path.at(-1) === "defer" ? "deferred command" : "cmd"}.`;
    }
    case "tooling-cmd":
    case "tooling-cmds": {
      const step = match.site === "tooling-cmds" && match.relativePath[1] === "cmd";
      return `Set ${bindings} to the ${binding} and write ${shell} in the command. The shell reads it when the ${step ? "step" : "task"} runs.`;
    }
    default:
      return undefined;
  }
};
