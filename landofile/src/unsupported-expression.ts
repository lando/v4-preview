import { EXPRESSION_HELPER_NAMES, type ExpressionTemplate, expressionCallees } from "@lando/sdk/expressions";
import { suggestionForUnknownKey } from "@lando/sdk/schema";

type ConfigPath = ReadonlyArray<string | number>;

/** Which shell, if any, reads a command written at `path`. */
const commandShell = (path: ConfigPath): "host-or-service" | "service" | undefined => {
  const [root, name, field, index, leaf] = path;
  if (typeof name !== "string") return undefined;
  if (root === "tooling")
    return (field === "cmd" && index === undefined) ||
      (field === "cmds" && typeof index === "number" && (leaf === undefined || leaf === "cmd"))
      ? "host-or-service"
      : undefined;
  if (root === "events" && typeof field === "number")
    return index === undefined || index === "cmd" || index === "defer" ? "host-or-service" : undefined;
  if (root !== "services") return undefined;
  if ((field === "readiness" || field === "healthcheck") && index === "command" && leaf === undefined)
    return "host-or-service";
  return (field === "command" || field === "readiness" || field === "healthcheck") && index === undefined
    ? "service"
    : undefined;
};

export const shellParameterSuggestion = (path: ConfigPath, name: string): string => {
  switch (commandShell(path)) {
    case "host-or-service":
      return `Write $\${${name}} to pass it to a container shell, $${name} in a service: ":host" command, or {{ env.${name} }} for your host's value.`;
    case "service":
      return `Write $\${${name}} to pass it to the service's shell, or {{ env.${name} }} for your host's value.`;
    case undefined:
      return `Write {{ env.${name} }} for your host's value, or $\${${name}} to keep the text as written.`;
  }
};

/** The message and repair for helper names no evaluator defines, or undefined when every callee exists. */
export const unknownHelperIssue = (
  template: ExpressionTemplate,
  path: ConfigPath,
): { readonly message: string; readonly suggestion: string } | undefined => {
  const unknown = [...expressionCallees(template)].filter((callee) => !EXPRESSION_HELPER_NAMES.has(callee));
  const [first] = unknown;
  if (first === undefined) return undefined;
  const names = unknown.map((name) => `"${name}"`).join(", ");
  return {
    message: `Unknown expression ${unknown.length === 1 ? "helper" : "helpers"} ${names} at ${path.join(".")}.`,
    suggestion:
      suggestionForUnknownKey(first, [...EXPRESSION_HELPER_NAMES]) ??
      "Check the helper name. Built-in helpers include default, lower, upper, join, and replace.",
  };
};
