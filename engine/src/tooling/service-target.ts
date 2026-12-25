import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import type { ToolingServiceRef } from "@lando/landofile/tooling-normalize";
import { ToolingExecError } from "@lando/sdk/errors";
import { expressionScopeMemberPaths } from "@lando/sdk/expressions";
import {
  type AppPlanBase,
  type ValidationIssuePath,
  formatValidationIssuePath,
  suggestionForUnknownKey,
} from "@lando/sdk/schema";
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
  const template = serviceExpressions?.sites.find(
    (candidate) =>
      candidate.path.length === path.length && candidate.path.every((segment, i) => segment === path[i]),
  )?.template;
  return {
    path: authoredPath?.at(-1) === "service" ? authoredPath : effectivePath,
    template: template?.segments.some((segment) => segment.kind !== "LiteralSegment") ? template : undefined,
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
      return `Change ${formatValidationIssuePath(source.locate?.(varPath)?.path ?? varPath)}`;
    },
  };
};

export const serviceNames = (services: AppPlanBase["services"]): readonly string[] =>
  Object.values(services)
    .map((service) => String(service.name))
    .sort();

/**
 * The one description of a service target the app does not have, for the run that refuses it and the
 * lint finding that reports it first. `path` is where the author wrote the target.
 */
export const unknownServiceText = (
  target: {
    readonly name: string;
    readonly path: string;
    /** What produced the name when it is not literal text, such as `flag --service`. */
    readonly origin?: string | undefined;
    /** How to change a name that is not literal text. */
    readonly edit?: string | undefined;
  },
  services: readonly string[],
): { readonly message: string; readonly remediation: string } => {
  const { path, origin, edit } = target;
  const name = target.name === "" ? '""' : target.name;
  const message = `${path} names service ${name}${origin === undefined ? "" : ` (${origin})`}, but this app has no such service.`;
  if (services.length === 0)
    return {
      message,
      remediation:
        edit === undefined
          ? `Declare the service in the Landofile, or change ${path} to ":host" to run on the host.`
          : `Declare a service in the Landofile. ${edit} to target it.`,
    };
  const list = services.join(", ");
  const guess = suggestionForUnknownKey(target.name, services);
  return {
    message,
    remediation: [
      ...(guess === undefined ? [] : [guess]),
      edit === undefined ? `Change ${path} to one of: ${list}.` : `${edit} to select one of: ${list}.`,
    ].join(" "),
  };
};

export const unknownServiceError = (
  tool: string,
  target: { readonly name: string; readonly selection?: ServiceSelection },
  services: AppPlanBase["services"],
): ToolingExecError => {
  const { name, selection } = target;
  const names = serviceNames(services);
  if (selection === undefined)
    return new ToolingExecError({
      tool,
      message: `${tool} runs in service ${name === "" ? '""' : name}, but this app has no such service.`,
      remediation:
        names.length === 0 ? "Declare a service in the Landofile." : `Use one of: ${names.join(", ")}.`,
    });
  const actions = new Map<string, string>();
  const path = formatValidationIssuePath(selection.path);
  if (selection.flag !== undefined)
    actions.set(`flag --${selection.flag}`, `Pass a different value for flag --${selection.flag}`);
  if (selection.template !== undefined) {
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
  const literal = inputs.length === 0 && selection.template === undefined;
  return new ToolingExecError({
    tool,
    ...(selection.variable === undefined ? {} : { variable: selection.variable }),
    ...unknownServiceText(
      {
        name,
        path,
        ...(literal
          ? {}
          : {
              origin: `from ${inputs.length === 0 ? "an expression" : inputs.join(", ")}`,
              edit: inputs.length === 0 ? `Change ${path}` : [...new Set(actions.values())].join(" or "),
            }),
      },
      names,
    ),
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
