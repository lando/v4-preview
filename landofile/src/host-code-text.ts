import { statSync } from "node:fs";
import { resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  type EventStep,
  SecretRef,
  type ToolingTaskShape,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { approvalDetail, exactText, quoted } from "./approval-text.ts";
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

/** Expression sites of one task or step, relative to it, and the project it belongs to. */
export interface HostCodeContext {
  readonly sites: InvocationProgram;
  readonly appRoot: string;
}

const isSecretRef = Schema.is(SecretRef);

/** A value as it runs: what planning put into its expressions is filled in, and the rest stays written out. */
const shown = (value: unknown, path: ValidationIssuePath, { sites }: HostCodeContext, command = false) => {
  const site = sites.find((candidate) => Bun.deepEquals(candidate.path, path));
  if (site !== undefined) return knownTemplateSource(site, command);
  if (isSecretRef(value)) return `\${secret:${value.reference}}`;
  return typeof value === "string" ? value : JSON.stringify(value);
};

const shellWord = (word: string) => (/^[\w./:@%+=,~-]+$/u.test(word) ? word : JSON.stringify(word));

/** A command string, or an argv list with its words kept apart. */
const commandText = (value: unknown, path: ValidationIssuePath, context: HostCodeContext): string =>
  Array.isArray(value)
    ? value.map((word, index) => shellWord(shown(word, [...path, index], context))).join(" ")
    : shown(value, path, context, true);

/** The exact text of a command that has no expressions left to fill in. */
export const commandLines = (command: unknown): readonly string[] =>
  exactText(commandText(command, [], { sites: [], appRoot: "" }));

/** `NAME=value` in the sentence, or one on each line when there are several. */
const assignments = (
  entries: readonly (readonly [name: string, value: string])[],
  condition = "",
): readonly string[] => {
  const pairs = entries.map(([name, value]) => `${quoted(name)}=${quoted(value)}`);
  return pairs.length < 2
    ? pairs.map((pair) => `  with ${pair}${condition}`)
    : [`  with these values${condition}:`, ...pairs.map((pair) => `    ${pair}`)];
};

const entriesAt = (value: unknown, path: ValidationIssuePath, context: HostCodeContext) =>
  isPlainRecord(value)
    ? Object.entries(value).map(([name, entry]) => [name, shown(entry, [...path, name], context)] as const)
    : [];

const isFile = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
};

/**
 * An approval covers the text of a command, not a file it runs, so say so for each word that is one. This
 * is no shell parser: a word it cannot place is left out.
 */
const editableFiles = (command: string, dir: string | undefined, { appRoot }: HostCodeContext) => {
  if (dir !== undefined && isTemplated(dir)) return [];
  const words = command
    .split(/[\s;|&<>()'"`=$]+/u)
    .filter((word) => word.includes("/") && !isTemplated(word));
  return [...new Set(words)].flatMap((word) => {
    const file = resolve(appRoot, dir ?? ".", word);
    if (!isPathWithin(appRoot, file)) return [];
    return isFile(file) ? [`  Later changes to ${quoted(word)} won't ask again.`] : [];
  });
};

const place = (service: unknown, path: ValidationIssuePath, context: HostCodeContext) =>
  service === undefined || service === ":host"
    ? []
    : [`  on this computer or in a service, whichever this gives: ${quoted(shown(service, path, context))}`];

const runLines = (
  run: {
    readonly command: string;
    readonly dir?: { readonly value: string; readonly path: ValidationIssuePath } | undefined;
    readonly env: readonly (readonly [string, string])[];
    /** What else the command is given. */
    readonly inputs?: readonly string[];
  },
  context: HostCodeContext,
): readonly string[] => {
  const dir = run.dir === undefined ? undefined : shown(run.dir.value, run.dir.path, context);
  return [
    ...exactText(run.command),
    ...(dir === undefined ? [] : [`  in ${quoted(/^[./~{$]/u.test(dir) ? dir : `./${dir}`)}`]),
    ...assignments(run.env),
    ...(run.inputs ?? []),
    ...editableFiles(run.command, dir, context),
  ];
};

/** The declared inputs a command reads. Their values come from the project unless whoever runs it gives one. */
const taskInputs = (task: ToolingTaskShape, text: string, context: HostCodeContext): readonly string[] => {
  const reads = (scope: string) => new RegExp(`\\b${scope}\\b`, "u").test(text);
  const vars = Object.entries(reads("vars") ? (task.vars ?? {}) : {}).map(([name, value]) => {
    const path = ["vars", name];
    return typeof value === "object"
      ? ([`vars.${name}`, `the output of ${shown(value.sh, [...path, "sh"], context, true)}`] as const)
      : ([`vars.${name}`, shown(value, path, context)] as const);
  });
  const defaults = (["flags", "args"] as const).flatMap((scope) =>
    Object.entries(reads(scope) ? (task[scope] ?? {}) : {}).flatMap(([name, input]) =>
      input.default === undefined
        ? []
        : [[`${scope}.${name}`, shown(input.default, [scope, name, "default"], context)] as const],
    ),
  );
  return [...assignments(vars), ...assignments(defaults, " unless you give another")];
};

const toolingSiteLines = (
  task: ToolingTaskShape,
  site: Pick<ToolingHostSite, "command" | "kind" | "path">,
  context: HostCodeContext,
): readonly string[] => {
  const command = commandText(valueAtPath(task, site.command), site.command, context);
  const own = valueAtPath(task, site.path);
  const step: Readonly<Record<string, unknown>> = isPlainRecord(own) ? own : {};
  const isVar = site.kind === "tooling-var";
  // A variable's command gets neither the task's folder once it names its own target, nor its environment.
  const inherits = !isVar || step.service === undefined;
  const dir =
    typeof step.dir === "string"
      ? { value: step.dir, path: [...site.path, "dir"] }
      : inherits && task.dir !== undefined
        ? { value: task.dir, path: ["dir"] }
        : undefined;
  const env = new Map([
    ...(isVar ? [] : entriesAt(task.env, ["env"], context)),
    ...entriesAt(step.env, [...site.path, "env"], context),
  ]);
  const text = JSON.stringify([command, dir, [...env]]);
  return [
    ...runLines({ command, dir, env: [...env], inputs: taskInputs(task, text, context) }, context),
    ...(step.service === undefined
      ? place(task.service, ["service"], context)
      : place(step.service, [...site.path, "service"], context)),
  ];
};

/** What one host command of a task, or the command behind one of its variables, does. */
export const toolingSiteDetail = (
  name: string,
  task: ToolingTaskShape,
  site: Pick<ToolingHostSite, "command" | "kind" | "path">,
  context: HostCodeContext,
): string =>
  approvalDetail(
    site.kind === "tooling-var"
      ? `Run when you use \`lando ${quoted(name)}\`, to set ${quoted(formatValidationIssuePath([...site.path]))}`
      : `Run when you use \`lando ${quoted(name)}\``,
    ...toolingSiteLines(task, site, context),
  );

const authoredText = (entry: unknown): readonly string[] =>
  exactText(JSON.stringify(entry, undefined, 2) ?? "");

/** A task Lando can't take apart, so its whole declaration is shown. */
export const toolingEntryDetail = (name: string, entry: unknown): string =>
  approvalDetail(
    `Run when you use \`lando ${quoted(name)}\``,
    "  Lando can't tell which part of this task runs on your computer, so this is all of it:",
    ...authoredText(entry),
  );

const PHASES: Readonly<Record<string, string>> = {
  "pre-init": "before the app gets ready to start",
  "post-init": "after the app gets ready to start",
  "pre-start": "before the app starts",
  "post-start": "after the app starts",
  "pre-stop": "before the app stops",
  "post-stop": "after the app stops",
  "pre-restart": "before the app restarts",
  "post-restart": "after the app restarts",
  "pre-rebuild": "before the app is rebuilt",
  "post-rebuild": "after the app is rebuilt",
  "pre-destroy": "before the app is destroyed",
  "post-destroy": "after the app is destroyed",
  "post-pull": "after `lando pull`",
  "post-push": "after `lando push`",
  "post-switch": "after the app switches to another remote",
  "post-code-sync": "after code is copied from or to a remote",
};

const phase = (event: string): string =>
  (Object.hasOwn(PHASES, event) ? PHASES[event] : undefined) ??
  (event.startsWith("pre-")
    ? `before \`lando ${quoted(event.slice(4))}\``
    : event.startsWith("post-")
      ? `after \`lando ${quoted(event.slice(5))}\``
      : `at ${quoted(event)}`);

const stepAction = (step: Exclude<EventStep, string>) => {
  if ("task" in step && step.task !== undefined) return { field: "task", value: step.task } as const;
  if ("command" in step && step.command !== undefined)
    return { field: "command", value: step.command } as const;
  return "cmd" in step && step.cmd !== undefined
    ? ({ field: "cmd", value: step.cmd } as const)
    : ({ field: "defer", value: "defer" in step ? step.defer : undefined } as const);
};

/** When a step runs and what it is given, for every field that changes that. */
const stepConditions = (step: Exclude<EventStep, string>, context: HostCodeContext): readonly string[] => {
  const loop = "for" in step ? step.for : undefined;
  return [
    ...(step.if === undefined ? [] : [`  only if ${quoted(shown(step.if, ["if"], context))}`]),
    ...(loop === undefined ? [] : [`  once for each of ${quoted(filledJson(loop, ["for"], context))}`]),
    ...("defer" in step && step.defer !== undefined
      ? ["  last, after the other steps, even when one of them fails"]
      : []),
    ...(step.silent === true ? ["  without showing its output"] : []),
    ...(step.ignoreError === true ? ["  and going on when it fails"] : []),
  ];
};

const filled = (value: unknown, path: ValidationIssuePath, context: HostCodeContext): unknown =>
  Array.isArray(value)
    ? value.map((entry, index) => filled(entry, [...path, index], context))
    : isPlainRecord(value)
      ? Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [key, filled(entry, [...path, key], context)]),
        )
      : typeof value === "string"
        ? shown(value, path, context)
        : value;

const filledJson = (value: unknown, path: ValidationIssuePath, context: HostCodeContext): string =>
  JSON.stringify(filled(value, path, context));

const stepInputs = (step: Exclude<EventStep, string>, context: HostCodeContext): readonly string[] => {
  const given = (["vars", "args", "flags"] as const).flatMap((group) => {
    const values: unknown = Reflect.get(step, group);
    return Object.entries(isPlainRecord(values) ? values : {}).map(([name, value]) => {
      const path = [group, name];
      const text = typeof value === "string" ? shown(value, path, context) : filledJson(value, path, context);
      return [path.join("."), text] as const;
    });
  });
  const raw: unknown = Reflect.get(step, "raw");
  return [
    ...assignments(given),
    ...(raw === undefined
      ? []
      : [`  with these extra arguments: ${quoted(filledJson(raw, ["raw"], context))}`]),
  ];
};

const stepLines = (step: EventStep, context: HostCodeContext): readonly string[] => {
  if (typeof step === "string") return exactText(shown(step, [], context, true));
  const { field, value } = stepAction(step);
  if (field === "task" || field === "command")
    return [
      ...(field === "command" ? exactText(shown(value, [field], context)) : []),
      ...stepInputs(step, context),
      ...stepConditions(step, context),
    ];
  const dir = "dir" in step ? step.dir : undefined;
  return [
    ...runLines(
      {
        command: shown(value, [field], context, true),
        dir: dir === undefined ? undefined : { value: dir, path: ["dir"] },
        env: entriesAt("env" in step ? step.env : undefined, ["env"], context),
      },
      context,
    ),
    ...stepConditions(step, context),
    ...place("service" in step ? step.service : undefined, ["service"], context),
  ];
};

/** Everything a `task:` or `command:` step makes run on this computer, which can have been approved before. */
export const reachedHostCode = (
  step: Parameters<typeof eventStepHostSites>[0],
  targets: EventHostTargets,
  { sites, appRoot }: HostCodeContext,
  own: InvocationProgram = [],
): readonly string[] =>
  eventStepHostSites(step, targets, own).flatMap((site): readonly string[] => {
    switch (site.kind) {
      case "step":
      case "file":
        return [];
      case "script":
        return [
          `  It runs the script behind \`lando ${quoted(site.id.replace(/^app:/u, ""))}\` in .lando/scripts.`,
          "  A change to that script asks again.",
        ];
      case "task": {
        const task = targets.tasks[site.name];
        const context = { sites: sitesUnder(sites, ["tooling", site.name]), appRoot };
        return task === undefined
          ? []
          : [
              ...(typeof step !== "string" && "task" in step && step.task !== undefined
                ? []
                : [`  The task ${quoted(site.name)} runs:`]),
              ...toolingHostSites(task).flatMap((entry, index) => [
                ...(index === 0 ? [] : ["  Then:"]),
                ...toolingSiteLines(task, entry, context),
              ]),
            ];
      }
      case "event":
        return [
          `  A step runs ${phase(site.event)}:`,
          ...stepLines(site.step, {
            sites: sitesUnder(sites, ["events", site.event, site.index]),
            appRoot,
          }),
        ];
      default:
        return site satisfies never;
    }
  });

export const eventStepDetail = (
  event: string,
  step: EventStep,
  reached: readonly string[],
  context: HostCodeContext,
): string => {
  const action = typeof step === "string" ? undefined : stepAction(step);
  const headline =
    action?.field === "task"
      ? `Run the task ${quoted(shown(action.value, ["task"], context))} ${phase(event)}`
      : action?.field === "command"
        ? `Run this Lando command ${phase(event)}`
        : `Run ${phase(event)}`;
  return approvalDetail(headline, ...stepLines(step, context), ...reached);
};

/** An event step that is not a valid one, shown as it is written. */
export const eventEntryDetail = (event: string, entry: unknown): string =>
  approvalDetail(
    `Run ${phase(event)}`,
    "  Lando can't tell what this step runs on your computer, so this is all of it:",
    ...authoredText(entry),
  );
