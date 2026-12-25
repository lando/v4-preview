import {
  type ExpressionNode,
  type ExpressionTemplate,
  expressionScopeMemberPaths,
  expressionScopeRoots,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { type EventStep, type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { Result } from "effect";
import { expressionSource } from "./expression-source.ts";
import {
  type EventHostTargets,
  eventStepHostSites,
  isInactiveEventStep,
  isTemplated,
  valuesOfItems,
} from "./host-code.ts";
import { type InvocationProgram, type InvocationSite, sitesUnder } from "./invocation-sites.ts";
import { EVENT_DATA_ENV_PREFIX } from "./tooling-normalize.ts";

/** A field of a project event step, or of a task it runs, that would let a run decide what the host runs. */
export interface EventHostChoice {
  readonly path: ValidationIssuePath;
  readonly message: string;
  readonly suggestion: string;
}

export const HOST_BY_EXPRESSION =
  'An expression can\'t choose `":host"`, because the project could change it after you approve the step.';
export const HOST_AS_TEXT = 'Write `service: ":host"` as text, in a step of its own.';

/** `item` and `key` count as event data when `for` reads the event. */
type EventScope = "event" | "item" | "key";

const readsAny = (template: ExpressionTemplate | ExpressionNode, scopes: readonly EventScope[]) => {
  const roots = expressionScopeRoots(template);
  return scopes.some((scope) => roots.has(scope));
};

/** `event.plan` holds nearly every project setting, and the whole event or a computed member can give it. */
const readsPlan = (template: ExpressionTemplate): boolean => {
  const { paths, analyzable } = expressionScopeMemberPaths(template, "event");
  return !analyzable || paths.some(([member]) => member === "plan");
};

const variableName = (expression: ExpressionNode): string => {
  const [members] = expressionScopeMemberPaths(expression, "event").paths;
  const parts = members?.filter((part) => part !== undefined) ?? ["value"];
  return `${EVENT_DATA_ENV_PREFIX}${parts
    .join("_")
    .replace(/([a-z])([A-Z])/gu, "$1_$2")
    .replace(/\W/gu, "_")
    .toUpperCase()}`;
};

/** What a field reads from the event, as written, and the variable that can carry it instead. */
const eventReads = ({ expression, template }: InvocationSite, scopes: readonly EventScope[]) => {
  // The compiled template names captured values, so what we show comes from the authored text.
  const authored = Result.getOrElse(parseLandofileValueEither(expression, { filePath: "" }), () => template);
  return authored.segments.flatMap((segment) => {
    if (segment.kind !== "InterpolationSegment" || !readsAny(segment.expression, scopes)) return [];
    const source = expressionSource(segment.expression);
    const name = variableName(segment.expression);
    return [{ source, name, entry: `\`${name}: ${quoteYamlScalar(`{{ ${source} }}`)}\`` }];
  });
};

/** The text a message is about: a step's own command, what a step hands on, or a task the step runs. */
type Reader = "step" | "input" | "task";

/** The `env` a field's command gets, or undefined for a field that is not a variable. */
const variableOf = (path: ValidationIssuePath, reader: Reader): string | undefined =>
  path[0] === "env" ? String(path[1]) : reader === "task" && path[2] === "env" ? String(path[3]) : undefined;

const suggestionFor = (
  path: ValidationIssuePath,
  reader: Reader,
  reads: ReturnType<typeof eventReads>,
): string => {
  if (reads.every(({ source }) => source === "event.app.id"))
    return "Use `{{ app.name }}`, which is the same value.";
  const variable = variableOf(path, reader);
  if (variable !== undefined) {
    const name = `${EVENT_DATA_ENV_PREFIX}${variable.toUpperCase()}`;
    return `Rename the variable to \`${name}\`, and use \`$${name}\` in the command.`;
  }
  const entries = reads.map(({ entry }) => entry).join(" and ");
  const names = reads.map(({ name }) => `\`$${name}\``).join(" and ");
  if (reader === "input")
    return `Write it as text, or replace this step with a \`cmd\` step that has \`service: ":host"\` and ${entries} in \`env\`, and use ${names} in its command.`;
  const env = `the ${path[0] === "vars" ? "variable" : reader}'s \`env\``;
  if (path[0] === "cmd" && path.length > 1)
    return `Add ${entries} to ${env}, and write the command as one line of text that uses ${names}, since a list doesn't read variables.`;
  const field = path.at(-1) ?? "cmd";
  return typeof field === "number" || ["cmd", "defer", "sh"].includes(field)
    ? `Add ${entries} to ${env}, and use ${names} in the command.`
    : `Write it as text. If the command needs the value, add ${entries} to ${env} and use ${names} in the command.`;
};

/** The fields of one host step or host task that read the event where they may not. */
const refusedReads = (
  sites: InvocationProgram,
  reader: Reader,
  subject: string,
  scopes: readonly EventScope[],
): readonly EventHostChoice[] =>
  sites.flatMap((site) => {
    const { path, template } = site;
    if (path[0] === "if" || !readsAny(template, scopes)) return [];
    const plan = readsAny(template, ["event"]) && readsPlan(template);
    const isData = path[0] === "for" || variableOf(path, reader)?.startsWith(EVENT_DATA_ENV_PREFIX) === true;
    if (isData && !plan) return [];
    const reads = eventReads(site, scopes);
    const field = path.length === 0 ? "its command" : `\`${formatValidationIssuePath(path)}\``;
    const used = `${subject}, so ${field} can't use ${reads.map(({ source }) => `\`${source}\``).join(" and ")}`;
    return [
      plan
        ? {
            path,
            message: `${used}: it holds project settings, which could change after you approve the step.`,
            suggestion:
              "Use the setting itself, such as `{{ app.name }}`. Lando asks you again when a setting you approved changes.",
          }
        : {
            path,
            message: `${used}: the value could change after you approve the step.`,
            suggestion: suggestionFor(path, reader, reads),
          },
    ];
  });

/** Which steps and tasks `eventHostChoices` judges. `claims` says if some other code may own an `app:` name. */
export type EventHostChoiceTargets = Pick<EventHostTargets, "tasks" | "events"> & {
  readonly claims: EventHostTargets["isScript"];
};

const stepChoices = (
  { tasks, claims }: EventHostChoiceTargets,
  at: ValidationIssuePath,
  step: EventStep,
  sites: InvocationProgram,
): readonly EventHostChoice[] => {
  if (typeof step === "string" || isInactiveEventStep(step)) return [];
  const own = sitesUnder(sites, at);
  const inStep = (choices: readonly EventHostChoice[]) =>
    choices.map((choice) => ({ ...choice, path: [...at, ...choice.path] }));

  const service = own.find(({ path }) => path[0] === "service");
  if (service !== undefined && isTemplated(service.expression))
    if (valuesOfItems(step, service)?.includes(":host") === true)
      return inStep([{ path: ["service"], message: HOST_BY_EXPRESSION, suggestion: HOST_AS_TEXT }]);

  // A hook is judged where it is declared, so the events a command fires are left out here.
  const reached = eventStepHostSites(
    step,
    { tasks, events: {}, isScript: claims, outsideFiles: new Map() },
    own,
  );
  if (reached.length === 0) return [];
  const field = step.task !== undefined ? "task" : step.command !== undefined ? "command" : undefined;
  if (field !== undefined && reached.some(({ kind, reach }) => kind === "step" && reach === "unresolved"))
    return inStep([
      {
        path: [field],
        message: `Lando can't tell which ${field} this is before the step runs, so you couldn't review it first.`,
        suggestion: "Write the name as text, or as `{{ item }}` with the names listed as text in `for`.",
      },
    ]);
  const looped = own.some(({ path, template }) => path[0] === "for" && readsAny(template, ["event"]));
  const scopes: readonly EventScope[] = looped ? ["event", "item", "key"] : ["event"];
  const reader = field === undefined ? "step" : "input";
  return [
    ...inStep(refusedReads(own, reader, "This step runs on your computer", scopes)),
    ...reached.flatMap((site) =>
      site.kind === "task"
        ? refusedReads(
            sitesUnder(sites, ["tooling", site.name]),
            "task",
            `\`${formatValidationIssuePath(at)}\` runs this task on your computer`,
            field === "task" ? scopes : ["event"],
          ).map((choice) => ({ ...choice, path: ["tooling", site.name, ...choice.path] }))
        : [],
    ),
  ];
};

/**
 * Every place where a project event step that runs on the host, or a host task it runs, reads `event.*`
 * where it may not. Something can change those values after the approval, so they may only be data: in
 * `if`, in `for`, and in variables that start with `LANDO_EVENT_`, which no program looks for.
 */
export const eventHostChoices = (
  targets: EventHostChoiceTargets,
  sites: InvocationProgram,
): readonly EventHostChoice[] => {
  const choices = Object.entries(targets.events).flatMap(([event, steps]) =>
    steps.flatMap(({ index, step }) => stepChoices(targets, ["events", event, index], step, sites)),
  );
  return [...new Map(choices.map((choice) => [JSON.stringify(choice.path), choice])).values()];
};
