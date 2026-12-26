import { isPlainRecord } from "./record.ts";
import type { ShellDialect } from "./shell-context.ts";

/** The shell that runs a tooling command: `:host` uses Bun Shell, containers use POSIX sh. */
export const shellDialectForService = (service: unknown): ShellDialect =>
  service === ":host" ? "bun" : "posix";

/** An authored service target with expression syntax cannot name a dialect until it resolves. */
const serviceIsTemplate = (service: unknown): boolean =>
  typeof service === "string" && (service.includes("{{") || service.includes("${"));

const toolingSiteService = (task: unknown, path: readonly (string | number)[]): unknown => {
  if (!isPlainRecord(task)) return undefined;
  let service: unknown = task.service;
  if (path[0] === "cmds" && typeof path[1] === "number") {
    const step = Array.isArray(task.cmds) ? task.cmds[path[1]] : undefined;
    if (isPlainRecord(step) && typeof step.service === "string") service = step.service;
  } else if (path[0] === "vars" && typeof path[1] === "string") {
    const variable = isPlainRecord(task.vars) ? task.vars[path[1]] : undefined;
    if (isPlainRecord(variable) && typeof variable.service === "string") service = variable.service;
  }
  return service;
};

/**
 * Dialect for an authored tooling task site path. Undefined when the effective service target is
 * a template, because load-time checks cannot know which dialect the resolved target uses.
 */
export const toolingShellDialect = (
  task: unknown,
  path: readonly (string | number)[],
): ShellDialect | undefined => {
  const service = toolingSiteService(task, path);
  return serviceIsTemplate(service) ? undefined : shellDialectForService(service);
};

/** Dialect for a _resolved_ tooling task site path: callers pass a task whose target sites are evaluated. */
export const resolvedToolingShellDialect = (
  task: unknown,
  path: readonly (string | number)[],
): ShellDialect => shellDialectForService(toolingSiteService(task, path));

const atPath = (value: unknown, path: readonly (string | number)[]): unknown => {
  let current = value;
  for (const key of path) {
    if (Array.isArray(current) && typeof key === "number") current = current[key];
    else if (isPlainRecord(current) && typeof key === "string") current = current[key];
    else return undefined;
  }
  return current;
};

/**
 * Dialect for an authored command path, or undefined when an authored service template means the
 * dialect is unknown at load time (the load-time refusal checks then treat the site as ambiguous
 * and defer to invocation binding).
 */
export const authoredShellDialect = (
  path: readonly (string | number)[],
  document: unknown,
): ShellDialect | undefined => {
  const [root, name, ...rest] = path;
  if (root === "tooling" && typeof name === "string") {
    const task = atPath(document, ["tooling", name]);
    const defaults = atPath(document, ["toolingDefaults"]);
    const defaultService = isPlainRecord(defaults) ? defaults.service : undefined;
    if (typeof task === "string") {
      return serviceIsTemplate(defaultService) ? undefined : shellDialectForService(defaultService);
    }
    if (!isPlainRecord(task)) return "posix";
    const withDefault =
      task.service === undefined && defaultService !== undefined
        ? { ...task, service: defaultService }
        : task;
    return toolingShellDialect(withDefault, rest);
  }
  if (
    (root === "events" || root === "hostEvents") &&
    typeof name === "string" &&
    typeof rest[0] === "number"
  ) {
    const step = atPath(document, [root, name, rest[0]]);
    if (!isPlainRecord(step)) return "posix";
    return serviceIsTemplate(step.service) ? undefined : shellDialectForService(step.service);
  }
  return "posix";
};
