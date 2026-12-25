import { isAbsolute } from "node:path";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  type EventStep,
  SecretRef,
  type ToolingTaskShape,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import type { ApprovalDetail, ApprovalText } from "./approval-text.ts";
import {
  type EventHostTargets,
  type ToolingHostSite,
  eventStepHostSites,
  isTemplated,
  toolingHostSites,
} from "./host-code.ts";
import { knownTemplateSource } from "./invocation-captures.ts";
import { type InvocationProgram, sitesUnder } from "./invocation-sites.ts";
import { valueAtPath } from "./validation-suggestions.ts";

type Lines = readonly string[];
const isSecretRef = Schema.is(SecretRef);

/** A value as it runs: what planning put into its expressions is filled in, and the rest stays written out. */
export const filled = (
  value: unknown,
  path: ValidationIssuePath,
  sites: InvocationProgram,
  command = false,
): unknown => {
  const site = sites.find((candidate) => Bun.deepEquals(candidate.path, path));
  if (site !== undefined) return knownTemplateSource(site, command);
  if (isSecretRef(value)) return `\${secret:${value.reference}}`;
  if (Array.isArray(value)) return value.map((entry, index) => filled(entry, [...path, index], sites));
  return isPlainRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, filled(entry, [...path, key], sites)]),
      )
    : value;
};

export const written = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

type Values = Readonly<Record<string, string>>;

/** Reads the fields of the declaration at `path`, filled in. */
const fieldsOf = (value: unknown, sites: InvocationProgram, path: ValidationIssuePath = []) => {
  const read = (name: string) =>
    isPlainRecord(value) && value[name] !== undefined
      ? filled(value[name], [...path, name], sites)
      : undefined;
  return {
    read,
    text: (name: string) => {
      const entry = read(name);
      return entry === undefined ? undefined : written(entry);
    },
    values: (name: string): Values => {
      const entries = read(name);
      return isPlainRecord(entries)
        ? Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, written(entry)]))
        : {};
    },
  };
};

const shellWord = (word: string) =>
  /^[\w./:@%+=,~-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** A command string, or an argv list with its words kept apart. `path` is where `sites` place it. */
export const commandText = (
  command: unknown,
  path: ValidationIssuePath = [],
  sites: InvocationProgram = [],
): string => {
  const value = filled(command, path, sites, true);
  return Array.isArray(value) ? value.map((word) => shellWord(written(word))).join(" ") : written(value);
};

/** The value on Lando's own line, or one line for each when there are several. */
const listed = (entries: Lines, condition = ""): Lines =>
  entries.length < 2
    ? entries.map((entry) => `  with ${entry}${condition}`)
    : [`  with these values${condition}:`, ...entries.map((entry) => `    ${entry}`)];

/** Where a command starts. A `command:` step runs all it reaches in the app's folder. */
type StartFolder = "caller" | "app";

export const folderLine = (text: ApprovalText, dir: string | undefined, start: StartFolder): string => {
  const from = start === "app" ? "the app's folder" : "the folder you run Lando from";
  if (dir === undefined || /^\.?\/*$/u.test(dir)) return `  in ${from}`;
  if (isAbsolute(dir)) return `  in ${text.quoted(dir)}`;
  return isTemplated(dir) || dir.split(/[\\/]/u).includes("..")
    ? `  in ${text.quoted(dir)}, starting from ${from}`
    : `  in ${text.quoted(dir)}, inside ${from}`;
};

/** Only an expression that a run decides needs a line; every other listed command runs on this computer. */
const placeLines = (text: ApprovalText, service: string | undefined): Lines =>
  service === undefined || service === ":host"
    ? []
    : [`  on this computer or in a service, whichever this gives: ${text.quoted(service)}`];

/** What an event step gives the task or command it names, in place of the task's own values. */
interface StepInputs {
  readonly vars: Values;
  readonly flags: Values;
  readonly args: Values;
}

const stepInputs = (step: EventStep, sites: InvocationProgram): StepInputs => {
  const { values } = fieldsOf(step, sites);
  return { vars: values("vars"), flags: values("flags"), args: values("args") };
};

const assignments = (text: ApprovalText, values: Values, scope = ""): Lines =>
  Object.entries(values).map(([name, value]) => text.assigned(`${scope}${name}`, value));

/**
 * Every variable and default the project declares, for a command that reads any of them. `given` replaces
 * them in an event; whoever runs a task by hand can give another flag or argument.
 */
const inputLines = (
  text: ApprovalText,
  task: ToolingTaskShape,
  sites: InvocationProgram,
  given: StepInputs | undefined,
): Lines => {
  const vars = Object.entries({ ...task.vars, ...given?.vars }).map(([name, value]) => {
    const label = `vars.${name}`;
    const replaced = given?.vars[name];
    if (replaced !== undefined || typeof value !== "object")
      return text.assigned(label, replaced ?? written(filled(value, ["vars", name], sites)));
    const service =
      fieldsOf(value, sites, ["vars", name]).text("service") ?? fieldsOf(task, sites).text("service");
    const place =
      service === ":host"
        ? ""
        : service === undefined
          ? ", which runs in the app's main service"
          : `, which runs in service ${text.quoted(service)}`;
    return `${text.quoted(label)} set to the output of ${text.quoted(commandText(value.sh, ["vars", name, "sh"], sites))}${place}`;
  });
  const defaults = (["flags", "args"] as const).flatMap((scope) =>
    Object.entries(task[scope] ?? {}).flatMap(([name, { default: fallback }]) => {
      const value =
        given?.[scope][name] ??
        (fallback === undefined ? undefined : written(filled(fallback, [scope, name, "default"], sites)));
      return value === undefined ? [] : [text.assigned(`${scope}.${name}`, value)];
    }),
  );
  return given === undefined
    ? [...listed(vars), ...listed(defaults, " unless you give another")]
    : listed([...vars, ...defaults]);
};

/** How a task gets to run: by hand, or from an event step that can give it values. */
interface TaskRun {
  readonly start: StartFolder;
  readonly given?: StepInputs;
}

const toolingSiteLines = (
  text: ApprovalText,
  task: ToolingTaskShape,
  site: Pick<ToolingHostSite, "command" | "kind" | "path">,
  sites: InvocationProgram,
  { start, given }: TaskRun,
): Lines => {
  const command = commandText(valueAtPath(task, site.command), site.command, sites);
  const step = fieldsOf(valueAtPath(task, site.path), sites, site.path);
  const whole = fieldsOf(task, sites);
  const isVar = site.kind === "tooling-var";
  // A variable's command never gets the task's environment. It gets the task's folder only when it names no
  // target of its own, and never from a `command:` step.
  const inherits = !isVar || (step.text("service") === undefined && start === "caller");
  const dir = step.text("dir") ?? (inherits ? whole.text("dir") : undefined);
  const env = { ...(isVar ? {} : whole.values("env")), ...step.values("env") };
  const service = step.text("service") ?? whole.text("service");
  const readsInputs = /\b(?:vars|flags|args)\b/u.test(JSON.stringify([command, dir, env, service]));
  return [
    ...text.lines(command),
    folderLine(text, dir, start),
    ...listed(assignments(text, env)),
    ...(readsInputs ? inputLines(text, task, sites, given) : []),
    ...placeLines(text, service),
  ];
};

/** What one host command of a task, or the command behind one of its variables, does. */
export const toolingSiteDetail = (
  text: ApprovalText,
  name: string,
  task: ToolingTaskShape,
  site: Pick<ToolingHostSite, "command" | "kind" | "path">,
  sites: InvocationProgram,
): ApprovalDetail => [
  `Run when you use \`lando ${text.quoted(name)}\`${
    site.kind === "tooling-var" ? `, to set ${text.quoted(formatValidationIssuePath(site.path))}` : ""
  }`,
  ...toolingSiteLines(text, task, site, sites, { start: "caller" }),
];

const declaration = (text: ApprovalText, entry: unknown): Lines =>
  text.lines(JSON.stringify(entry, undefined, 2) ?? "");

/** A task Lando can't take apart, so its whole declaration is shown. */
export const toolingEntryDetail = (text: ApprovalText, name: string, entry: unknown): ApprovalDetail => [
  `Run when you use \`lando ${text.quoted(name)}\``,
  "  Lando can't tell which part of this task runs on your computer, so this is all of it:",
  ...declaration(text, entry),
];

const APP_EVENTS: Readonly<Record<string, string>> = {
  init: "the app gets ready to start",
  start: "the app starts",
  stop: "the app stops",
  restart: "the app restarts",
  rebuild: "the app is rebuilt",
  destroy: "the app is destroyed",
  switch: "the app switches to another remote",
  "code-sync": "code is copied from or to a remote",
};

const phase = (text: ApprovalText, event: string): string => {
  const [, side, name = ""] = /^(pre|post)-(.+)$/su.exec(event) ?? [];
  if (side === undefined) return `at ${text.quoted(event)}`;
  const known = Object.hasOwn(APP_EVENTS, name) ? APP_EVENTS[name] : undefined;
  return `${side === "pre" ? "before" : "after"} ${known ?? `\`lando ${text.quoted(name)}\``}`;
};

const stepField = (step: Exclude<EventStep, string>) =>
  (["task", "command", "cmd"] as const).find((name) => Reflect.get(step, name) !== undefined) ?? "defer";

const loopLine = (text: ApprovalText, loop: unknown): string => {
  const choices = (values: unknown) =>
    Array.isArray(values)
      ? values.map((value) => text.quoted(written(value))).join(", ")
      : text.quoted(written(values));
  return isPlainRecord(loop) && isPlainRecord(loop.matrix)
    ? `  once for each mix of ${Object.entries(loop.matrix)
        .map(([axis, values]) => `${text.quoted(axis)}: ${choices(values)}`)
        .join(" and ")}`
    : `  once for each of: ${choices(loop)}`;
};

/** When a step runs, for every field that changes that. */
const conditionLines = (
  text: ApprovalText,
  step: Exclude<EventStep, string>,
  sites: InvocationProgram,
): Lines => {
  const { read, text: at } = fieldsOf(step, sites);
  const condition = at("if") ?? "true";
  const loop = read("for");
  return [
    ...(condition === "true" ? [] : [`  only if ${text.quoted(condition)}`]),
    ...(loop === undefined ? [] : [loopLine(text, loop)]),
    ...("defer" in step && step.defer !== undefined
      ? ["  last, after the other steps, even when one of them fails"]
      : []),
    ...(step.silent === true ? ["  without showing its output"] : []),
    ...(step.ignoreError === true ? ["  and carry on if it fails"] : []),
  ];
};

/** What the step itself runs. `inTask` means the task it reaches lists the step's values already. */
const stepLines = (
  text: ApprovalText,
  step: EventStep,
  sites: InvocationProgram,
  start: StartFolder,
  inTask: boolean,
): Lines => {
  if (typeof step === "string") return text.lines(commandText(step, [], sites));
  const field = stepField(step);
  const { read, text: at, values } = fieldsOf(step, sites);
  if (field === "task" || field === "command") {
    const given = stepInputs(step, sites);
    const raw = read("raw");
    return [
      ...(field === "command" ? text.lines(at(field) ?? "") : []),
      ...(inTask
        ? []
        : listed(
            (["vars", "flags", "args"] as const).flatMap((scope) =>
              assignments(text, given[scope], `${scope}.`),
            ),
          )),
      ...(Array.isArray(raw) && raw.length > 0
        ? [`  with these extra arguments: ${raw.map((word) => text.quoted(written(word))).join(" ")}`]
        : []),
      ...conditionLines(text, step, sites),
    ];
  }
  return [
    ...text.lines(commandText(Reflect.get(step, field), [field], sites)),
    folderLine(text, at("dir"), start),
    ...listed(assignments(text, values("env"))),
    ...conditionLines(text, step, sites),
    ...placeLines(text, at("service")),
  ];
};

const taskLines = (
  text: ApprovalText,
  name: string,
  task: ToolingTaskShape,
  sites: InvocationProgram,
  run: TaskRun,
): readonly Lines[] =>
  // A variable's command runs before the task's own, unless the step gives the variable a value.
  toolingHostSites(task)
    .filter(({ kind, path }) => kind !== "tooling-var" || run.given?.vars[String(path[1])] === undefined)
    .sort((left, right) => Number(right.kind === "tooling-var") - Number(left.kind === "tooling-var"))
    .map((site) => [
      site.kind === "tooling-var"
        ? `  To set ${text.quoted(formatValidationIssuePath(site.path))}, the task ${text.quoted(name)} runs:`
        : `  The task ${text.quoted(name)} runs:`,
      ...toolingSiteLines(text, task, site, sites, run),
    ]);

/** Everything a `task:` or `command:` step makes run on this computer, which can have been approved before. */
export interface ReachedText {
  /** The step names a task that is listed here, along with the values the step gives it. */
  readonly inTask: boolean;
  readonly lines: (text: ApprovalText, given: StepInputs) => Lines;
}

export const reachedHostCode = (
  step: Parameters<typeof eventStepHostSites>[0],
  targets: EventHostTargets,
  sites: InvocationProgram,
  own: InvocationProgram = [],
): ReachedText => {
  const reached = eventStepHostSites(step, targets, own);
  const start =
    typeof step !== "string" && "command" in step && step.command !== undefined ? "app" : "caller";
  return {
    inTask: reached[0]?.kind === "task",
    lines: (text, given) => {
      // A hook's own sites follow it, so its values go to the tasks after it.
      let inputs = given;
      return reached.flatMap((site, index): Lines => {
        switch (site.kind) {
          case "step":
          case "file":
            return [];
          case "script":
            return [
              `  It runs the script behind \`lando ${text.quoted(site.id.replace(/^app:/u, ""))}\` in .lando/scripts.`,
              "  A change to that script asks again.",
            ];
          case "task": {
            const task = targets.tasks[site.name];
            return task === undefined
              ? []
              : taskLines(text, site.name, task, sitesUnder(sites, ["tooling", site.name]), {
                  start,
                  given: inputs,
                }).flat();
          }
          case "event": {
            const own = sitesUnder(sites, ["events", site.event, site.index]);
            inputs = stepInputs(site.step, own);
            return [
              `  A step runs ${phase(text, site.event)}:`,
              ...stepLines(text, site.step, own, start, reached[index + 1]?.kind === "task"),
            ];
          }
          default:
            return site satisfies never;
        }
      });
    },
  };
};

export const eventStepDetail = (
  text: ApprovalText,
  event: string,
  step: EventStep,
  sites: InvocationProgram,
  outside: Lines,
  reached: ReachedText | undefined,
): ApprovalDetail => {
  const field = typeof step === "string" ? undefined : stepField(step);
  const when = phase(text, event);
  const headline =
    field === "task"
      ? `Run the task ${text.quoted(fieldsOf(step, sites).text("task") ?? "")} ${when}`
      : field === "command"
        ? `Run this Lando command ${when}`
        : `Run ${when}`;
  return [
    headline,
    ...stepLines(text, step, sites, "caller", reached?.inTask === true),
    ...outside,
    ...(reached?.lines(text, stepInputs(step, sites)) ?? []),
  ];
};

/** An event step that is not a valid one, shown as it is written. */
export const eventEntryDetail = (text: ApprovalText, event: string, entry: unknown): ApprovalDetail => [
  `Run ${phase(text, event)}`,
  "  Lando can't tell what this step runs on your computer, so this is all of it:",
  ...declaration(text, entry),
];
