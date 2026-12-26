/**
 * Lando 3 `tooling:` as Lando 4 tooling tasks.
 *
 * Lando 3 registered a task only when its value was a mapping. The disabling
 * value `false` passes through; other non-mappings become `false`.
 * Positional arguments written into the task name, yargs `options`, and `positionals` become
 * declared `args` and `flags`. A command list becomes ordered `cmds` steps,
 * with `{service: command}` entries as service-targeted step objects.
 */
import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ClaimReporter } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import { lowerFlags, lowerPositionals } from "./lower-tooling-input.ts";
import { type V4Wire, asStringArray, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { lowerText } from "./lowering-report.ts";

/** What the events lowerer needs to know about one converted task. */
export interface LoweredTask {
  /** Task-level service selector, not a flag's default value. */
  readonly service: string | undefined;
}

export interface LoweredTooling {
  readonly tooling: Readonly<Record<string, V4Wire | false>>;
  readonly tasks: ReadonlyMap<string, LoweredTask>;
}

const TASK_NAME = /^([^\s[\]<>]+)((?:\s+(?:\[[^\]\s]+\]|<[^>\s]+>))*)\s*$/u;
const POSITIONAL_PARAMETER = /\$(?:[0-9@*#]|\{[0-9@*#])/u;
const TRAILING_BACKGROUND = /(?<![&|])&\s*$/u;
const RESERVED_ENV = /^LANDO(?:_|$)/u;

interface Step {
  readonly cmd: string;
  readonly service?: string;
}

const lowerCommands = (
  value: unknown,
  path: Lando3Path,
  { cursor, report }: ClaimReporter,
): ReadonlyArray<Step> | undefined => {
  const items: readonly unknown[] = Array.isArray(value) ? value : [value];
  const steps: Step[] = [];
  let failed = false;
  items.forEach((item, index) => {
    const itemPath = Array.isArray(value) ? [...path, index] : path;
    if (hasPlainObjectPrototype(item) && !isLegacyTagged(item)) {
      const [[service, command] = [], ...extra] = Object.entries(item);
      const cmd = lowerText(command, [...itemPath, String(service)], report);
      if (typeof service !== "string" || typeof cmd !== "string") {
        failed = true;
        if (cmd === null) return;
        report(
          "unsupported",
          itemPath,
          "A {service: command} entry must map one service to one command string.",
          "Split the entry into one command string per service before converting.",
        );
        return;
      }
      cursor.take([...itemPath, service]);
      for (const [ignored] of extra) {
        report(
          "dropped",
          [...itemPath, ignored],
          "Lando 3 ran only the first service of a {service: command} entry and ignored this one.",
          "Add a separate command entry for this service if it should run.",
        );
      }
      steps.push({ cmd, service });
      return;
    }
    cursor.take(itemPath);
    const cmd = lowerText(item, itemPath, report);
    if (typeof cmd !== "string") {
      failed = true;
      if (cmd === undefined) {
        report(
          "unsupported",
          itemPath,
          "A tooling command must be a string or a {service: command} entry.",
          "Rewrite the command as a string before converting.",
        );
      }
      return;
    }
    if (typeof item === "string" && TRAILING_BACKGROUND.test(cmd)) {
      report(
        "dropped",
        itemPath,
        "Lando 3 ran this command in the background; Lando 4 runs it in the foreground.",
        "Start long-running processes from the service's own command, or background them inside a script.",
      );
      steps.push({ cmd: cmd.replace(TRAILING_BACKGROUND, "").trimEnd() });
      return;
    }
    steps.push({ cmd });
  });
  return failed ? undefined : steps;
};

const lowerEnv = (
  value: unknown,
  path: Lando3Path,
  { cursor, report }: ClaimReporter,
): V4Wire | undefined => {
  cursor.take(path);
  const pairs = asStringArray(value);
  const entries: ReadonlyArray<readonly [string, unknown, Lando3Path]> =
    hasPlainObjectPrototype(value) && !isLegacyTagged(value)
      ? Object.entries(value).map(([key, entry]) => [key, entry, [...path, key]])
      : (pairs ?? []).map((pair, index) => {
          const equals = pair.indexOf("=");
          const entryPath = Array.isArray(value) ? [...path, index] : path;
          return equals < 0
            ? [pair, "", entryPath]
            : [pair.slice(0, equals), pair.slice(equals + 1), entryPath];
        });
  if (pairs === undefined && (!hasPlainObjectPrototype(value) || isLegacyTagged(value))) {
    report(
      "dropped",
      path,
      "Tooling env must be a mapping or a list of variable assignments.",
      "Set environment variables in the generated Landofile.",
    );
  }
  const env: Record<string, unknown> = {};
  for (const [key, entry, entryPath] of entries) {
    cursor.take(entryPath);
    if (RESERVED_ENV.test(key)) {
      report(
        "dropped",
        entryPath,
        `${key} is reserved by Lando 4 and cannot be set on a tooling task.`,
        "Rename the variable, or rely on the value Lando 4 provides.",
      );
      continue;
    }
    const text = lowerText(entry, entryPath, report);
    if (text === null) continue;
    if (text !== undefined) env[key] = text;
    else if (typeof entry === "number" || typeof entry === "boolean") env[key] = entry;
    else {
      report(
        "dropped",
        entryPath,
        "Tooling environment values must be strings, numbers, or booleans.",
        "Set a scalar value for this variable in the generated Landofile.",
      );
    }
  }
  return Object.keys(env).length === 0 ? undefined : env;
};

const lowerTaskText = (path: Lando3Path, { cursor, report }: ClaimReporter): string | null | undefined => {
  const value = cursor.take(path);
  const text = lowerText(value, path, report);
  if (value !== undefined && text === undefined)
    report(
      "dropped",
      path,
      "This tooling field requires text.",
      "Supply a text value in the generated task.",
    );
  return text;
};

const DROPPED_TASK_KEYS: Readonly<Record<string, readonly [string, string]>> = {
  stdio: [
    "Lando 3 connected the command's input and output as this says. Lando 4 has no setting for it.",
    "Redirect input or output inside cmd if the task needs it.",
  ],
  level: [
    "Lando 4 has no tooling level; every task runs against the loaded app.",
    'Run app-independent helpers from a host script or a task with service: ":host".',
  ],
  usage: [
    "Lando 4 builds usage text from the task's flags and args.",
    "Describe expected input in the task description, flags, and args.",
  ],
  examples: [
    "Lando 4 tooling has no examples field.",
    "Move the examples into the task description or project documentation.",
  ],
  interactive: [
    "Lando 3 read interactive on a task's options; on the task itself it asked nothing.",
    "To ask for a value in Lando 4, add prompt.message to a flag or arg.",
  ],
};

const lowerTask = (
  name: string,
  positionalTokens: string,
  entry: Record<string, unknown>,
  path: Lando3Path,
  reporting: ClaimReporter,
  inheritedTasks: ReadonlySet<string>,
): { readonly task: V4Wire; readonly facts: LoweredTask } | undefined => {
  const { cursor, report } = reporting;
  const task: Record<string, unknown> = {};
  const options = hasPlainObjectPrototype(entry.options) ? entry.options : {};
  let service: string | undefined;
  const serviceFlags = new Map<string, string>();
  const lowerService = (target: string, targetPath: Lando3Path): string | undefined => {
    if (!target.startsWith(":")) return target;
    const flag = target.slice(1);
    const option = options[flag];
    if (!hasPlainObjectPrototype(option) || option.boolean === true || option.type === "boolean") {
      report(
        "unsupported",
        targetPath,
        `service: ${target} reads the service from option ${flag}, which this task does not declare as a value option.`,
        `Declare a ${flag} option, or set a fixed service before converting.`,
      );
      return undefined;
    }
    const renamed = flag === "host" ? "host-service" : flag;
    if (flag === "host") {
      if (Object.hasOwn(options, renamed)) {
        report(
          "unsupported",
          targetPath,
          "The host option cannot become host-service because the task also declares a host-service option.",
          "Rename the host-service option before converting.",
        );
        return undefined;
      }
      report(
        "needs-review",
        targetPath,
        'The host option became the host-service flag, because service: ":host" runs on the host in Lando 4.',
        "Pass --host-service where you passed --host.",
      );
    }
    serviceFlags.set(flag, renamed);
    return `:${renamed}`;
  };
  if (typeof entry.service === "string") {
    cursor.take([...path, "service"]);
    const target = lowerService(entry.service, [...path, "service"]);
    if (target === undefined) return undefined;
    task.service = target;
    service = target;
  } else if (entry.service !== undefined) {
    report(
      "unsupported",
      [...path, "service"],
      "A tooling service must be a single service name.",
      "Choose one service, or split the task into one step per service.",
    );
    return undefined;
  }

  const description = lowerTaskText([...path, "description"], reporting);
  if (typeof description === "string") task.description = description;

  cursor.take([...path, "cmd"]);
  const inheritsCommand = entry.cmd === undefined && inheritedTasks.has(name);
  const commands = inheritsCommand ? [] : lowerCommands(entry.cmd ?? name, [...path, "cmd"], reporting);
  if (commands === undefined) return undefined;
  if (entry.cmd === undefined && !inheritsCommand) {
    report(
      "generated",
      [...path, "cmd"],
      `Lando 3 ran the task name as its command, so the task runs ${name}.`,
      "Review the generated cmd.",
    );
  }
  const loweredCommands: Step[] = [];
  for (const [index, step] of commands.entries()) {
    if (step.service === undefined) loweredCommands.push(step);
    else {
      const targetPath = Array.isArray(entry.cmd)
        ? [...path, "cmd", index, step.service]
        : [...path, "cmd", step.service];
      const target = lowerService(step.service, targetPath);
      if (target === undefined) return undefined;
      loweredCommands.push({ cmd: step.cmd, service: target });
    }
  }
  const [first] = loweredCommands;
  if (commands.length === 1 && first !== undefined && first.service === undefined) task.cmd = first.cmd;
  else if (!inheritsCommand) {
    task.cmds = loweredCommands.map((step) => (step.service === undefined ? step.cmd : { ...step }));
    report(
      "needs-review",
      [...path, "cmd"],
      "The command list became ordered cmds steps. Lando 4 passes caller arguments to the last step only; Lando 3 appended them to every command.",
      "Review which step should receive caller arguments.",
    );
  }
  if (commands.some((step) => POSITIONAL_PARAMETER.test(step.cmd))) {
    report(
      "needs-review",
      [...path, "cmd"],
      "This command reads positional parameters. Lando 4 passes caller input from $1 on, declared flags first as --name=value, so positions can differ from Lando 3.",
      "Check each positional reference against the task's input before relying on it.",
    );
  }

  const dir = lowerTaskText([...path, "dir"], reporting);
  if (typeof dir === "string") task.dir = dir;
  const env = entry.env === undefined ? undefined : lowerEnv(entry.env, [...path, "env"], reporting);
  if (env !== undefined) task.env = env;
  const user = lowerTaskText([...path, "user"], reporting);
  if (typeof user === "string") {
    task.user = user;
    report("rewritten", [...path, "user"], "user moved to the task user.", "Review the task user.");
  }
  if (typeof entry.disabled === "boolean") {
    cursor.take([...path, "disabled"]);
    task.disabled = entry.disabled;
    report("rewritten", [...path, "disabled"], "disabled moved to the task.", "Review the disabled task.");
  } else if (entry.disabled !== undefined)
    report(
      "dropped",
      [...path, "disabled"],
      "Tooling disabled must be true or false.",
      "Set disabled: true to disable the task.",
    );
  const flags = lowerFlags(entry.options, [...path, "options"], reporting, serviceFlags);
  if (flags !== undefined) task.flags = flags;
  const args = lowerPositionals(positionalTokens, entry.positionals, path, reporting);
  if (args === "invalid") return undefined;
  if (args !== undefined) task.args = args;
  if (commands.length === 1 && flags === undefined && args === undefined) {
    task.wrapper = true;
    report(
      "generated",
      path,
      "Lando 3 passed every argument and flag to this task's command, so the converted task sets wrapper: true.",
      "Remove wrapper: true if the command is a script that does not handle --help.",
    );
  }
  for (const [key, [message, remediation]] of Object.entries(DROPPED_TASK_KEYS)) {
    if (Object.hasOwn(entry, key)) report("dropped", [...path, key], message, remediation);
  }
  return { task, facts: { service } };
};

/** `inheritedTasks` already have a command: one that names only other settings keeps it, as in Lando 3. */
export const lowerTooling = (
  value: unknown,
  reporting: ClaimReporter,
  inheritedTasks: ReadonlySet<string> = new Set(),
): LoweredTooling => {
  const { cursor, report } = reporting;
  const tooling: Record<string, V4Wire | false> = {};
  const tasks = new Map<string, LoweredTask>();
  cursor.take(["tooling"]);
  if (!hasPlainObjectPrototype(value) || isLegacyTagged(value)) {
    if (value !== undefined)
      report(
        "dropped",
        ["tooling"],
        "Tooling must be an inline mapping.",
        "List tasks by name under tooling.",
      );
    return { tooling, tasks };
  }
  for (const [key, entry] of Object.entries(value)) {
    const path = ["tooling", key];
    const match = TASK_NAME.exec(key);
    const name = match?.[1];
    if (match === null || name === undefined || Object.hasOwn(tooling, name)) {
      report(
        "unsupported",
        path,
        `Tooling task ${key} does not name a single Lando 4 command.`,
        "Rename the task to one word, with positional arguments in brackets after it, before converting.",
      );
      continue;
    }
    if (isLegacyTagged(entry)) {
      report(
        "unsupported",
        path,
        "A tooling task must be an inline mapping; tagged references are not read.",
        "Inline the task mapping before converting.",
      );
      continue;
    }
    if (!hasPlainObjectPrototype(entry)) {
      cursor.mapTo(path);
      tooling[name] = false;
      tasks.set(name, { service: undefined });
      if (entry === false) continue;
      report(
        "rewritten",
        path,
        "Lando 3 removed a task whose value is not a mapping; it is now false to keep it disabled.",
        "Delete the task instead if nothing else defines it.",
      );
      continue;
    }
    cursor.take(path);
    const lowered = lowerTask(name, match[2] ?? "", entry, path, reporting, inheritedTasks);
    if (lowered === undefined) {
      cursor.mapTo(path);
      continue;
    }
    tooling[name] = lowered.task;
    tasks.set(name, lowered.facts);
  }
  return { tooling, tasks };
};
