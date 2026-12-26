import { isAbsolute } from "node:path";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  type EventStep,
  SecretRef,
  type ToolingTaskShape,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import type { ApprovalDetail, ApprovalText } from "./approval-text.ts";
import {
  type EventHostTargets,
  type EventStepPlace,
  type ToolingHostSite,
  eventStepHostSites,
  toolingHostSites,
} from "./host-code.ts";
import { knownTemplateSource } from "./invocation-captures.ts";
import { type InvocationProgram, sitesUnder } from "./invocation-sites.ts";
import { inspectToolingInput } from "./tooling-input-normalize.ts";
import { consumedToolingInputs } from "./tooling-invocation-input.ts";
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
  if (dir === undefined || /^(?:\.\/*)?$/u.test(dir)) return `  in ${from}`;
  return isAbsolute(dir) ? `  in ${text.quoted(dir)}` : `  in ${text.quoted(dir)}, starting from ${from}`;
};

/** The environment a command gets, with each secret as a reference. */
const environmentLines = (text: ApprovalText, env: Readonly<Record<string, unknown>>): Lines =>
  listed(Object.entries(env).map(([name, value]) => text.assigned(name, written(filled(value, [], [])))));

/** Only an expression that a run decides needs a line; every other listed command runs on this computer. */
const placeLines = (text: ApprovalText, service: string | undefined): Lines =>
  service === undefined || service === ":host"
    ? []
    : [`  on this computer or in a service, whichever this gives: ${text.quoted(service)}`];

const INPUTS = ["vars", "flags", "args"] as const;

/**
 * Every variable the project declares and every default the task reads, for a command that reads any
 * input. Whoever runs the task can give another flag or argument.
 */
const inputLines = (
  text: ApprovalText,
  task: ToolingTaskShape,
  sites: InvocationProgram,
  read: ReturnType<typeof consumedToolingInputs>,
): Lines => {
  const vars = Object.entries(task.vars ?? {}).map(([name, value]) => {
    const label = `vars.${name}`;
    if (typeof value !== "object") return text.assigned(label, written(filled(value, ["vars", name], sites)));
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
    Object.entries(task[scope] ?? {}).flatMap(([name, { default: value }]) =>
      value === undefined || !read[scope].has(name)
        ? []
        : [text.assigned(`${scope}.${name}`, written(filled(value, [scope, name, "default"], sites)))],
    ),
  );
  return [...listed(vars), ...listed(defaults, " unless you give another")];
};

/** The declared inputs that nothing reads, which `lowerToolingInput` adds to the last command. */
const addedLines = (
  text: ApprovalText,
  task: ToolingTaskShape,
  sites: InvocationProgram,
  read: ReturnType<typeof consumedToolingInputs>,
): Lines => {
  const inputs = Result.getOrUndefined(inspectToolingInput(task));
  const entry = (label: string, value: unknown, path: ValidationIssuePath, isSwitch = false) => {
    if (value === undefined || (isSwitch && value === false)) return [text.quoted(label), ", if you give it"];
    const shown = isSwitch ? text.quoted(label) : text.assigned(label, written(filled(value, path, sites)));
    return [shown, ", unless you give another"];
  };
  const added = [
    ...(inputs?.flags ?? [])
      .filter(({ name }) => !read.flags.has(name))
      .map(({ name, boolean }) =>
        entry(`--${name}`, task.flags?.[name]?.default, ["flags", name, "default"], boolean),
      ),
    ...(inputs?.args ?? [])
      .filter(({ name }) => !read.args.has(name))
      .map(({ name }) => entry(`args.${name}`, task.args?.[name]?.default, ["args", name, "default"])),
  ];
  const [only] = added;
  return added.length === 1 && only !== undefined
    ? [`  with ${only.join(" added to the end")}`]
    : added.length === 0
      ? []
      : ["  with these added to the end, in this order:", ...added.map((words) => `    ${words.join("")}`)];
};

const toolingSiteLines = (
  text: ApprovalText,
  task: ToolingTaskShape,
  site: Pick<ToolingHostSite, "command" | "kind" | "path">,
  sites: InvocationProgram,
  start: StartFolder,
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
  const read = consumedToolingInputs(task, sites);
  const isLast = !isVar && (task.cmds === undefined || site.path[1] === task.cmds.length - 1);
  const readsInputs = /\b(?:vars|flags|args)\b/u.test(JSON.stringify([command, dir, env, service]));
  const byHand =
    isVar && start === "app" && step.text("service") === undefined ? whole.text("dir") : undefined;
  return [
    ...text.lines(command),
    folderLine(text, dir, start),
    ...(byHand === undefined ? [] : [`  or in ${text.quoted(byHand)} when you run the task yourself`]),
    ...environmentLines(text, env),
    ...(readsInputs ? inputLines(text, task, sites, read) : []),
    ...(isLast ? addedLines(text, task, sites, read) : []),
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
  ...toolingSiteLines(text, task, site, sites, "caller"),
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

/** What the step itself runs. */
const stepLines = (
  text: ApprovalText,
  step: EventStep,
  sites: InvocationProgram,
  start: StartFolder,
): Lines => {
  if (typeof step === "string") return text.lines(commandText(step, [], sites));
  const field = stepField(step);
  const { read, text: at, values } = fieldsOf(step, sites);
  if (field === "task" || field === "command") {
    const raw = read("raw");
    // A command that can't be a task has no values of the project's to replace.
    const replaces = field === "task" || !/^(?!app:)[\w:-]+$/u.test(at(field) ?? "");
    const given = INPUTS.flatMap((scope) =>
      Object.entries(values(scope)).map(([name, value]) => text.assigned(`${scope}.${name}`, value)),
    );
    return [
      ...(field === "command" ? text.lines(at(field) ?? "") : []),
      ...listed(given, replaces ? `, in place of any other value${given.length < 2 ? "" : "s"}` : ""),
      ...(Array.isArray(raw) && raw.length > 0
        ? [`  with these extra arguments: ${raw.map((word) => text.quoted(written(word))).join(" ")}`]
        : []),
      ...conditionLines(text, step, sites),
    ];
  }
  return [
    ...text.lines(commandText(Reflect.get(step, field), [field], sites)),
    folderLine(text, at("dir"), start),
    ...environmentLines(text, values("env")),
    ...conditionLines(text, step, sites),
    ...placeLines(text, at("service")),
  ];
};

const taskLines = (
  text: ApprovalText,
  name: string,
  task: ToolingTaskShape,
  sites: InvocationProgram,
  start: StartFolder,
): Lines =>
  // A variable's command runs before the task's own.
  [...toolingHostSites(task)]
    .sort((left, right) => Number(right.kind === "tooling-var") - Number(left.kind === "tooling-var"))
    .flatMap((site) => [
      site.kind === "tooling-var"
        ? `  To set ${text.quoted(formatValidationIssuePath(site.path))}, the task ${text.quoted(name)} runs:`
        : `  The task ${text.quoted(name)} runs:`,
      ...toolingSiteLines(text, task, site, sites, start),
    ]);

/** What a step does, for the line above its details. */
const stepHeadline = (text: ApprovalText, step: EventStep, sites: InvocationProgram, when: string) => {
  const field = typeof step === "string" ? undefined : stepField(step);
  return field === "task"
    ? `the task ${text.quoted(fieldsOf(step, sites).text("task") ?? "")} ${when}`
    : field === "command"
      ? `this Lando command ${when}`
      : when;
};

/** The task that the steps of a `pre-<task>` or `post-<task>` event belong to. */
export const taskOfHook = (event: string): string => event.replace(/^(?:pre|post)-/u, "");

/** Writes everything a `task:` or `command:` step makes run on this computer, approved before or not. */
export type ReachedText = (text: ApprovalText) => Lines;

/**
 * Each task is described as if somebody runs it by hand: the step that runs it lists what it gives. `at`
 * is where the step is declared, and `outside` says where the paths of a hook lead. `hookOf` is the task
 * whose `command:` step makes this step run as its hook.
 */
export const reachedHostCode = (
  step: Parameters<typeof eventStepHostSites>[0],
  targets: EventHostTargets,
  shownSites: InvocationProgram,
  at: EventStepPlace,
  outside: (text: ApprovalText, step: EventStep) => Lines,
  hookOf?: string,
): ReachedText => {
  const start =
    hookOf !== undefined || (typeof step !== "string" && "command" in step && step.command !== undefined)
      ? "app"
      : "caller";
  return (text) => {
    const sites = eventStepHostSites(step, targets, at);
    // Running a task yourself needs nothing more than its own approval and those of its hooks.
    const commands = sites.flatMap((site) => {
      switch (site.kind) {
        case "task":
          return [site.name];
        case "script":
          return [site.id.replace(/^app:/u, "")];
        case "event":
          return [taskOfHook(site.event)];
        default:
          return [];
      }
    });
    const byHand = [...new Set(hookOf === undefined ? commands : [hookOf, ...commands])];
    const lines = sites.flatMap((site): Lines => {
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
          if (task === undefined) return [];
          return text.repeats?.(JSON.stringify([start, site.name])) === true
            ? [`  The task ${text.quoted(site.name)} runs the same as above.`]
            : taskLines(text, site.name, task, sitesUnder(shownSites, ["tooling", site.name]), start);
        }
        case "event": {
          const hook = sitesUnder(shownSites, ["events", site.event, site.index]);
          return [
            `  A step runs ${stepHeadline(text, site.step, hook, phase(text, site.event))}:`,
            ...stepLines(text, site.step, hook, start),
            ...outside(text, site.step),
          ];
        }
        default:
          return site satisfies never;
      }
    });
    return byHand.length === 0
      ? lines
      : [
          ...lines,
          `  Approving this also lets you run ${byHand.map((name) => `\`lando ${text.quoted(name)}\``).join(" and ")} yourself, from any folder.`,
        ];
  };
};

export const eventStepDetail = (
  text: ApprovalText,
  event: string,
  step: EventStep,
  sites: InvocationProgram,
  outside: Lines,
  reached: ReachedText,
  start: StartFolder,
): ApprovalDetail => [
  `Run ${stepHeadline(text, step, sites, phase(text, event))}`,
  ...stepLines(text, step, sites, start),
  ...outside,
  ...reached(text),
];

/** An event step that is not a valid one, shown as it is written. */
export const eventEntryDetail = (text: ApprovalText, event: string, entry: unknown): ApprovalDetail => [
  `Run ${phase(text, event)}`,
  "  Lando can't tell what this step runs on your computer, so this is all of it:",
  ...declaration(text, entry),
];
