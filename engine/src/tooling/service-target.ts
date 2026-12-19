import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import type { ToolingServiceRef } from "@lando/landofile/tooling-normalize";
import { ToolingExecError } from "@lando/sdk/errors";
import { expressionScopeMemberPaths } from "@lando/sdk/expressions";
import type { AppPlanBase, ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";

type ServiceSelection = {
  readonly path: ValidationIssuePath;
  readonly template?: InvocationProgram[number]["template"] | undefined;
  readonly flag?: string | undefined;
  readonly variable?: string | undefined;
  readonly varEdit?: ((name: string) => string) | undefined;
};

export const toolingServiceSelection = (
  input: {
    readonly lookupKey: string;
    readonly source: {
      readonly locate?: (path: ValidationIssuePath) => { readonly path: ValidationIssuePath } | undefined;
    };
    readonly serviceExpressions?:
      | {
          readonly sites: InvocationProgram;
          readonly dynamicVars: ReadonlySet<string>;
          readonly callerVars: ReadonlySet<string>;
        }
      | undefined;
  },
  path: ValidationIssuePath,
  ref: ToolingServiceRef | undefined,
): ServiceSelection => {
  const { lookupKey, source, serviceExpressions } = input;
  const effectivePath = ["tooling", lookupKey, ...path];
  const authoredPath = source.locate?.(effectivePath)?.path;
  const site = serviceExpressions?.sites.find(
    (candidate) =>
      candidate.path.length === path.length && candidate.path.every((segment, i) => segment === path[i]),
  );
  return {
    path: authoredPath?.at(-1) === "service" ? authoredPath : effectivePath,
    template:
      site?.template.segments.every((segment) => segment.kind === "LiteralSegment") === true
        ? undefined
        : site?.template,
    flag: ref?.kind === "flag" ? ref.flag : undefined,
    variable: path[0] === "vars" && typeof path[1] === "string" ? path[1] : undefined,
    varEdit: (name) => {
      if (serviceExpressions?.callerVars.has(name) === true) return `Pass a different value for vars.${name}`;
      const varPath = [
        "tooling",
        lookupKey,
        "vars",
        name,
        ...(serviceExpressions?.dynamicVars.has(name) === true ? ["sh"] : []),
      ];
      return `Change ${(source.locate?.(varPath)?.path ?? varPath).join(".")}`;
    },
  };
};

export const availableServiceList = (services: AppPlanBase["services"]) =>
  Object.values(services)
    .map((service) => service.name)
    .sort()
    .join(", ");

export const unknownServiceError = (
  tool: string,
  target: { readonly name: string; readonly selection?: ServiceSelection },
  services: AppPlanBase["services"],
): ToolingExecError => {
  const { name, selection } = target;
  const displayName = name === "" ? '""' : name;
  const available = availableServiceList(services);
  const choices = available === "" ? "" : ` (available: ${available})`;
  const actions = new Map<string, string>();
  const path = selection?.path.join(".");
  if (selection?.flag !== undefined)
    actions.set(`flag --${selection.flag}`, `Pass a different value for flag --${selection.flag}`);
  if (selection?.template !== undefined) {
    for (const [varName] of expressionScopeMemberPaths(selection.template, "vars").paths)
      actions.set(
        `vars.${varName}`,
        selection.varEdit?.(varName) ?? `Supply a different value for vars.${varName}`,
      );
    for (const [flag] of expressionScopeMemberPaths(selection.template, "flags").paths)
      actions.set(`flag --${flag}`, `Pass a different value for flag --${flag}`);
    for (const [arg] of expressionScopeMemberPaths(selection.template, "args").paths)
      actions.set(`arg ${arg}`, `Pass a different value for arg ${arg}`);
    for (const [field] of expressionScopeMemberPaths(selection.template, "event").paths)
      actions.set(`event.${field}`, `Change the expression at ${path}`);
  }
  const inputs = [...actions.keys()];
  const origin =
    inputs.length === 0
      ? selection?.template === undefined
        ? " (literal)"
        : " (from an expression)"
      : inputs.length === 1
        ? ` (from ${inputs[0]})`
        : ` (using ${inputs.join(", ")})`;
  const edits = [...new Set(actions.values())];
  const edit =
    edits.length > 0
      ? edits.join(" or ")
      : path === undefined
        ? "Select an existing service"
        : `Change ${path}`;
  return new ToolingExecError({
    tool,
    ...(selection?.variable === undefined ? {} : { variable: selection.variable }),
    message:
      path === undefined
        ? `Tooling invocation ${tool} requested service ${displayName}, but no such service exists in the app plan${choices}.`
        : `${path} resolved to ${displayName}${origin}, which does not exist in the app plan${choices}.`,
    remediation:
      available === ""
        ? `Declare a service in the Landofile. ${edit} to target it.`
        : `${edit} to select one of: ${available}.`,
  });
};

export const checkToolingService = (
  plan: AppPlanBase,
  target: {
    readonly tool: string;
    readonly service: string | undefined;
    readonly selection: ServiceSelection;
  },
): Result.Result<string | undefined, ToolingExecError> => {
  const { tool, service, selection } = target;
  return service === undefined ||
    service === ":host" ||
    Object.values(plan.services).some((candidate) => candidate.name === service)
    ? Result.succeed(service)
    : Result.fail(unknownServiceError(tool, { name: service, selection }, plan.services));
};
