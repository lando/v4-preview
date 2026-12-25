import {
  type ExpressionContext,
  type ExpressionTemplate,
  expressionScopeMemberPaths,
  expressionScopeRoots,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import {
  type EventStep,
  type ValidationIssuePath,
  closestKeys,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { Result } from "effect";
import { expressionSource } from "./expression-source.ts";
import {
  type EventHostTargets,
  eventStepHostCode,
  isInactiveEventStep,
  isTemplated,
  valuesOfItems,
} from "./host-code.ts";
import { type InvocationProgram, type InvocationSite, sitesUnder } from "./invocation-sites.ts";
import { EVENT_DATA_ENV_PREFIX } from "./tooling-normalize.ts";

export const HOST_BY_EXPRESSION =
  'An expression can\'t choose `":host"`, because the project could change it after you approve the step.';
export const HOST_AS_TEXT = 'Write `service: ":host"` as text, in a step of its own.';

/** `item` and `key` count as event data when `for` reads the event. */
type EventScope = "event" | "item" | "key";

const scopesOf = (forReadsEvent: boolean): readonly EventScope[] =>
  forReadsEvent ? ["event", "item", "key"] : ["event"];

const readsAny = (template: ExpressionTemplate, scopes: readonly EventScope[]) => {
  const roots = expressionScopeRoots(template);
  return scopes.some((scope) => roots.has(scope));
};

export const readsEvent = ({ template }: Pick<InvocationSite, "template">) => readsAny(template, ["event"]);

/** `event.plan` holds nearly every project setting, and the whole event or a computed member can give it. */
const readsPlan = (template: ExpressionTemplate): boolean => {
  const { paths, analyzable } = expressionScopeMemberPaths(template, "event");
  return !analyzable || paths.some(([member]) => member === "plan");
};

/** Whether `path`, inside a step or task, is a variable that may carry event data into host code. */
export const isEventVariable = (path: ValidationIssuePath): boolean =>
  (path.length === 2 || path.length === 4) &&
  path.at(-2) === "env" &&
  String(path.at(-1)).startsWith(EVENT_DATA_ENV_PREFIX);

/**
 * What a field of a step or task that has host code reads and may not. Something can change an event's
 * values after the approval, so they may only be data: in `if`, in `for`, and in variables that start with
 * `LANDO_EVENT_`, which no program looks for. `event.plan` may only be in `if`.
 */
const refusedRead = (
  { path, template }: InvocationSite,
  scopes: readonly EventScope[],
): "plan" | "event" | undefined => {
  if (path[0] === "if" || !readsAny(template, scopes)) return undefined;
  if (readsEvent({ template }) && readsPlan(template)) return "plan";
  return path[0] === "for" || isEventVariable(path) ? undefined : "event";
};

/** The event data a run gives only to `LANDO_EVENT_` variables. Nothing else can read these scopes. */
export type EventData = Pick<ExpressionContext, EventScope>;

/** Renders a variable as text like any other text around an expression, so a list or an object works too. */
export const asText = (site: InvocationSite): InvocationSite => ({
  ...site,
  template: { ...site.template, whole: false },
});

/** Takes the event out of what the expressions of host code can read. */
export const withholdEvent = (context: ExpressionContext, forReadsEvent: boolean) => {
  const { event = {}, ...rest } = context;
  const eventData: EventData = { event };
  if (!forReadsEvent) return { context: rest, eventData };
  const { item, key, ...others } = rest;
  return { context: others, eventData: { ...eventData, item, key } };
};

/** The first field that reads withheld data, so a run can refuse before any part of the step or task starts. */
export const firstRefusedRead = (sites: InvocationProgram, eventData: EventData) =>
  sites.find((site) => refusedRead(site, scopesOf("item" in eventData)) !== undefined);

/** A field of a project event step, or of a task it runs, that would let a run decide what the host runs. */
export interface EventHostChoice {
  readonly path: ValidationIssuePath;
  readonly message: string;
  readonly suggestion: string;
}

const code = (text: string) => `\`${text}\``;

const variableName = (source: string) =>
  `${EVENT_DATA_ENV_PREFIX}${source
    .replace(/\bevent\b|^lando_event_/giu, " ")
    .replace(/([a-z])([A-Z])/gu, "$1_$2")
    .replace(/\W+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .toUpperCase()}`;

/** How to give a command of the step or task itself the values that a field reads. */
const suggestionFor = (
  { path, expression }: InvocationSite,
  sources: readonly string[],
  reader: "step" | "task" | "input",
  sites: InvocationProgram,
): string => {
  const env = path.at(-2) === "env" && path.length !== 3;
  if (env) {
    const name = variableName(String(path.at(-1)));
    return `Rename the variable to ${code(name)}, and use ${code(`$${name}`)} in the command.`;
  }
  const variables = new Map(sources.map((source) => [variableName(source), source]));
  const entries = [...variables]
    .map(([name, source]) => code(`${name}: ${quoteYamlScalar(`{{ ${source} }}`)}`))
    .join(" and ");
  const names = [...variables.keys()].map((name) => code(`$${name}`)).join(" and ");
  if (reader === "input")
    return `Write it as text, or replace this step with a \`cmd\` step that has \`service: ":host"\` and ${entries} in \`env\`, and use ${names} in its command.`;
  const inVariable = path[0] === "vars" && path.length > 2;
  const at = formatValidationIssuePath([...(inVariable ? path.slice(0, 2) : []), "env"]);
  const isSet = [...variables].every(([name, source]) =>
    sites.some(
      (site) =>
        formatValidationIssuePath(site.path) === `${at}.${name}` && site.expression === `{{ ${source} }}`,
    ),
  );
  const add = isSet ? "" : `add ${entries} to the ${inVariable ? "variable" : reader}'s \`env\`, and `;
  const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  if (path[0] === "cmd" && path.length > 1)
    return sentence(
      `${add}write the command as one line of text that uses ${names}, since a list doesn't read variables.`,
    );
  const field = path.at(-1) ?? "cmd";
  const use = `${add}use ${names} in the command${expression.includes("'") ? ", outside single quotes" : ""}.`;
  return typeof field === "number" || ["cmd", "defer", "sh"].includes(field)
    ? sentence(use)
    : `Write it as text. If the command needs the value, ${use}`;
};

/** The fields of one step or task that read the event where they may not. */
const refusedReads = (
  sites: InvocationProgram,
  scopes: readonly EventScope[],
  subject: string,
  advise: (site: InvocationSite, sources: readonly string[]) => string,
): readonly EventHostChoice[] =>
  sites.flatMap((site) => {
    const refused = refusedRead(site, scopes);
    if (refused === undefined) return [];
    const { path, template, expression } = site;
    // The compiled template names captured values, so what we show comes from the authored text.
    const authored = Result.getOrElse(
      parseLandofileValueEither(expression, { filePath: "" }),
      () => template,
    );
    const sources = authored.segments.flatMap((segment) =>
      segment.kind === "InterpolationSegment" && readsAny({ ...authored, segments: [segment] }, scopes)
        ? [expressionSource(segment.expression)]
        : [],
    );
    const field = path.length === 0 ? "its command" : code(formatValidationIssuePath(path));
    const used = `${subject} ${field} can't use ${[...new Set(sources)].map(code).join(" and ")}`;
    if (refused === "plan")
      return [
        {
          path,
          message: `${used}: it holds project settings, which could change after you approve the step.`,
          suggestion:
            "Use the setting itself, such as `{{ app.name }}`. Lando asks you again when a setting you approved changes.",
        },
      ];
    return [
      {
        path,
        message: `${used}: the value could change after you approve the step.`,
        suggestion: sources.every((source) => source === "event.app.id")
          ? "Use `{{ app.name }}`, which is the same value."
          : advise(site, sources),
      },
    ];
  });

/** For a name that no task has. Only the disk tells whether a script or plugin has it, so this can't say. */
const unknownName = (id: string, field: "task" | "lando", tasks: EventHostTargets["tasks"]) => {
  const name = id.slice("app:".length);
  // A `task:` step takes the bare name, so `task: app:boxed` finds no task either.
  const prefixed = field === "task" && Object.hasOwn(tasks, name);
  const close = prefixed ? name : closestKeys(name, Object.keys(tasks))[0];
  return {
    subject: `No task is called ${code(prefixed ? id : name)}, so it's a script${field === "lando" ? ", a plugin command," : ""} or a typo. Scripts${field === "lando" ? " and plugin commands" : ""} run on your computer, so`,
    hint:
      close === undefined
        ? ""
        : ` If you meant ${code(field === "lando" ? `app:${close}` : close)}, fix the name instead.`,
  };
};

/** `isScript` says if some other code may own an `app:` name that no task has. */
type EventHostChoiceTargets = Pick<EventHostTargets, "tasks" | "events" | "isScript"> & {
  /** Whether steps of this event get `event.*`. The `pre-` and `post-` hooks of a task don't. */
  readonly hasData: (event: string) => boolean;
};

const stepChoices = (
  targets: EventHostChoiceTargets,
  at: readonly ["events", string, number],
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

  if (!targets.hasData(at[1])) return [];
  const reached = eventStepHostCode(step, targets, own);
  if (reached.length === 0) return [];
  const field = step.task !== undefined ? "task" : step.lando !== undefined ? "lando" : undefined;
  if (field !== undefined && reached.some(({ kind, reach }) => kind === "step" && reach === "unresolved"))
    return inStep([
      {
        path: [field],
        message: `Lando can't tell which ${field === "lando" ? "command" : field} this is before the step runs, so you couldn't review it first.`,
        suggestion: "Write the name as text, or as `{{ item }}` with the names listed as text in `for`.",
      },
    ]);
  const scopes = scopesOf(own.some((site) => site.path[0] === "for" && readsEvent(site)));
  const tasks = reached.flatMap((site) => (site.kind === "task" ? [site.name] : []));
  const script = reached.find((site) => site.kind === "script");
  const unknown =
    field === undefined || script === undefined || tasks.length > 0
      ? undefined
      : unknownName(script.id, field, targets.tasks);
  const where = code(formatValidationIssuePath(at));
  const inputs = (["flags", "args", "raw"] as const).filter((name) => name in step).map(code);
  const byTask = (name: string) =>
    ` Also run the task with ${code(`task: ${name}`)} in ${where}, because \`lando:\` doesn't give it \`event.*\`.${
      inputs.length === 0
        ? ""
        : ` A \`task:\` step takes \`vars\` but not ${inputs.join(" or ")}, so set those values in the task.`
    }`;
  return [
    ...inStep(
      refusedReads(own, scopes, unknown?.subject ?? "This step runs on your computer, so", (site, sources) =>
        suggestionFor(site, sources, field === undefined ? "step" : "input", own),
      ).map((choice) => ({ ...choice, suggestion: `${choice.suggestion}${unknown?.hint ?? ""}` })),
    ),
    ...tasks.flatMap((name) => {
      const inTask = sitesUnder(sites, ["tooling", name]);
      return refusedReads(
        inTask,
        field === "task" ? scopes : ["event"],
        `${where} runs this task, which uses your computer, so`,
        (site, sources) =>
          `${suggestionFor(site, sources, "task", inTask)}${field === "task" ? "" : byTask(name)}`,
      ).map((choice) => ({ ...choice, path: ["tooling", name, ...choice.path] }));
    }),
  ];
};

/**
 * Every place where a project event step with host code, or a task it runs, reads `event.*` where it may
 * not. The run withholds those values anyway (`withholdEvent`); this names the place early.
 */
export const eventHostChoices = (
  targets: EventHostChoiceTargets,
  sites: InvocationProgram,
): readonly EventHostChoice[] => {
  const found = new Map<string, EventHostChoice>();
  for (const [event, steps] of Object.entries(targets.events))
    for (const { index, step } of steps)
      for (const choice of stepChoices(targets, ["events", event, index], step, sites)) {
        const key = JSON.stringify(choice.path);
        // Several steps can run one task.
        if (!found.has(key)) found.set(key, choice);
      }
  return [...found.values()];
};
