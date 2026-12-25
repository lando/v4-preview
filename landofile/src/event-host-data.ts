import {
  type ExpressionNode,
  type ExpressionTemplate,
  expressionScopeMemberPaths,
  expressionScopeRoots,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import {
  type EventStep,
  type ToolingTaskShape,
  type ValidationIssuePath,
  closestKeys,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { Result } from "effect";
import { expressionSource } from "./expression-source.ts";
import {
  type EventHostTargets,
  eventStepHostSites,
  isInactiveEventStep,
  isTemplated,
  toolingHostSites,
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

/** The text a message is about: a step's own command, what a step hands on, or a task the step runs. */
type Reader = "step" | "input" | "task";

type Env = Readonly<Record<string, unknown>> | undefined;

/**
 * A `LANDO_EVENT_` name for each value: the same one for the same value, and never one that `env` or a
 * part of the task uses for something else.
 */
const variableNames = (env: Env = {}, others: readonly Env[] = []) => {
  const taken = new Map<string, unknown>([
    ...others.flatMap((other) => Object.keys(other ?? {}).map((name) => [name, undefined] as const)),
    ...Object.entries(env),
  ]);
  return (text: string, value: string) => {
    const words = text
      .replace(/\bevent\b/gu, " ")
      .replace(/([a-z])([A-Z])/gu, "$1_$2")
      .replace(/\W+/gu, "_")
      .replace(/^_+|_+$/gu, "");
    const base = `${EVENT_DATA_ENV_PREFIX}${words.toUpperCase() || "VALUE"}`;
    let name = base;
    for (let count = 2; taken.has(name) && taken.get(name) !== value; count += 1) name = `${base}_${count}`;
    taken.set(name, value);
    return { name, exists: Object.hasOwn(env, name) };
  };
};

/** The variable a field sets, or undefined for a field that is not in an `env`. */
const variableOf = (path: ValidationIssuePath, reader: Reader): string | undefined =>
  path[0] === "env" ? String(path[1]) : reader === "task" && path[2] === "env" ? String(path[3]) : undefined;

const suggestionFor = (
  path: ValidationIssuePath,
  reader: Reader,
  authored: ExpressionTemplate,
  sources: readonly string[],
  nameOf: ReturnType<typeof variableNames>,
): string => {
  const variable = variableOf(path, reader);
  if (variable !== undefined) {
    const { name } = nameOf(variable.replace(/^lando_event_/iu, ""), `renamed ${variable}`);
    return `Rename the variable to \`${name}\`, and use \`$${name}\` in the command.`;
  }
  const reads = sources.map((source) => {
    const value = `{{ ${source} }}`;
    return { value, ...nameOf(source, value) };
  });
  const entries = reads
    .filter(({ exists }) => !exists)
    .map(({ name, value }) => `\`${name}: ${quoteYamlScalar(value)}\``)
    .join(" and ");
  const names = reads.map(({ name }) => `\`$${name}\``).join(" and ");
  if (reader === "input")
    return `Write it as text, or replace this step with a \`cmd\` step that has \`service: ":host"\` and ${entries} in \`env\`, and use ${names} in its command.`;
  const owner = path[0] === "vars" && path.length > 2 ? "variable" : reader;
  const add = entries === "" ? "" : `add ${entries} to the ${owner}'s \`env\`, and `;
  const field = path.at(-1) ?? "cmd";
  const quoted = authored.segments.some(
    (segment) => segment.kind === "LiteralSegment" && segment.text.includes("'"),
  );
  const fix =
    path[0] === "cmd" && path.length > 1
      ? `${add}write the command as one line of text that uses ${names}, since a list doesn't read variables.`
      : `${add}use ${names} in the command${quoted ? ", outside single quotes" : ""}.`;
  return typeof field === "number" || ["cmd", "defer", "sh"].includes(field)
    ? `${fix.charAt(0).toUpperCase()}${fix.slice(1)}`
    : `Write it as text. If the command needs the value, ${fix}`;
};

/** The fields of one host step or host task that read the event where they may not. */
const refusedReads = (
  sites: InvocationProgram,
  owner: {
    readonly reader: Reader;
    /** How the message starts, up to the field. */
    readonly subject: string;
    readonly namesAt: (path: ValidationIssuePath) => ReturnType<typeof variableNames>;
    /** What to do instead of, or after, the usual fix. */
    readonly insteadOfFix?: string | undefined;
    readonly afterFix?: string | undefined;
  },
  scopes: readonly EventScope[],
): readonly EventHostChoice[] =>
  sites.flatMap((site) => {
    const { path, template } = site;
    if (path[0] === "if" || !readsAny(template, scopes)) return [];
    const plan = readsAny(template, ["event"]) && readsPlan(template);
    const isData =
      path[0] === "for" || variableOf(path, owner.reader)?.startsWith(EVENT_DATA_ENV_PREFIX) === true;
    if (isData && !plan) return [];
    // The compiled template names captured values, so what we show comes from the authored text.
    const authored = Result.getOrElse(
      parseLandofileValueEither(site.expression, { filePath: "" }),
      () => template,
    );
    const sources = [
      ...new Set(
        authored.segments.flatMap((segment) =>
          segment.kind === "InterpolationSegment" && readsAny(segment.expression, scopes)
            ? [expressionSource(segment.expression)]
            : [],
        ),
      ),
    ];
    const field = path.length === 0 ? "its command" : `\`${formatValidationIssuePath(path)}\``;
    const used = `${owner.subject} ${field} can't use ${sources.map((source) => `\`${source}\``).join(" and ")}`;
    if (plan)
      return [
        {
          path,
          message: `${used}: it holds project settings, which could change after you approve the step.`,
          suggestion:
            "Use the setting itself, such as `{{ app.name }}`. Lando asks you again when a setting you approved changes.",
        },
      ];
    const fix = () => {
      const usual = suggestionFor(path, owner.reader, authored, sources, owner.namesAt(path));
      return owner.afterFix === undefined ? usual : `${usual} ${owner.afterFix}`;
    };
    return [
      {
        path,
        message: `${used}: the value could change after you approve the step.`,
        suggestion:
          owner.insteadOfFix ??
          (sources.every((source) => source === "event.app.id")
            ? "Use `{{ app.name }}`, which is the same value."
            : fix()),
      },
    ];
  });

/** The fields of a task that its host parts use. A part that can only run in a container has its own. */
const usedOnHost = (task: ToolingTaskShape) => {
  const parts = toolingHostSites(task);
  return ({ path: [field, index] }: InvocationSite): boolean => {
    switch (field) {
      case "cmd":
      case "cmds":
        return parts.some(
          ({ path }) => path[0] === field && path[1] === (field === "cmd" ? undefined : index),
        );
      case "env":
      case "dir":
        return parts.some(({ kind }) => kind === "tooling-command");
      default:
        return true;
    }
  };
};

const taskReads = (
  sites: InvocationProgram,
  task: ToolingTaskShape,
  subject: string,
  scopes: readonly EventScope[],
  afterFix: string | undefined,
) => {
  const parts = (task.cmds ?? []).map((part) => (typeof part === "string" ? undefined : part.env));
  const ofTask = variableNames(task.env, parts);
  const ofVariables = new Map(
    Object.entries(task.vars ?? {}).map(([name, variable]) => [
      name,
      variableNames(typeof variable === "object" ? variable.env : undefined),
    ]),
  );
  const namesAt = ([field, name, member]: ValidationIssuePath) =>
    (field === "vars" && member !== undefined ? ofVariables.get(String(name)) : undefined) ?? ofTask;
  return refusedReads(sites.filter(usedOnHost(task)), { reader: "task", subject, namesAt, afterFix }, scopes);
};

/** For a name that no task has. Only the disk tells whether a script or plugin has it, so this can't say. */
const unknownName = (id: string, field: "task" | "command", tasks: EventHostTargets["tasks"]) => {
  const name = id.slice("app:".length);
  const [close] = closestKeys(name, Object.keys(tasks));
  if (field === "command")
    return {
      subject: `No task is called \`${name}\`, so Lando treats \`${id}\` as a script or plugin command that runs on your computer, and`,
      insteadOfFix: close === undefined ? undefined : `Did you mean "app:${close}"?`,
    };
  // A `task:` step takes the bare name, so `task: app:boxed` finds no task either.
  const prefixed = Object.hasOwn(tasks, name);
  const meant = prefixed ? name : close;
  return {
    subject: `No task is called \`${prefixed ? id : name}\`, so Lando treats it as a script that runs on your computer, and`,
    insteadOfFix: meant === undefined ? undefined : `Did you mean "${meant}"?`,
  };
};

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
  const hostTasks = reached.flatMap((site) => (site.kind === "task" ? [site.name] : []));
  const script = reached.find((site) => site.kind === "script");
  const names = variableNames("env" in step ? step.env : undefined);
  const where = formatValidationIssuePath(at);
  return [
    ...inStep(
      refusedReads(
        own,
        {
          reader: field === undefined ? "step" : "input",
          subject: "This step runs on your computer, so",
          namesAt: () => names,
          ...(field !== undefined && script !== undefined && hostTasks.length === 0
            ? unknownName(script.id, field, tasks)
            : {}),
        },
        scopes,
      ),
    ),
    ...hostTasks.flatMap((name) => {
      const task = tasks[name];
      if (task === undefined) return [];
      return taskReads(
        sitesUnder(sites, ["tooling", name]),
        task,
        `\`${where}\` runs this task on your computer, so`,
        field === "task" ? scopes : ["event"],
        field === "task"
          ? undefined
          : `Also run the task with \`task: ${name}\` in \`${where}\`, because \`command:\` doesn't give it \`event.*\`.`,
      ).map((choice) => ({ ...choice, path: ["tooling", name, ...choice.path] }));
    }),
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
  // Steps that run the same task find the same fields, but one step's fix may need more than another's.
  return [
    ...new Map(choices.map((choice) => [JSON.stringify([choice.path, choice.suggestion]), choice])).values(),
  ];
};
