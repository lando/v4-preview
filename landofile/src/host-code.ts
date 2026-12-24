import { isAbsolute, win32 } from "node:path";
import {
  expressionScopeRoots,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  EventStep,
  ToolingDefaultsShape,
  ToolingTaskInput,
  type ToolingTaskShape,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { canonicalIdFromRelativePath } from "./bun-sh-identity.ts";
import { type CommandApproval, EVENT_COMMAND_APPROVAL } from "./event-commands.ts";
import { type HostChoiceSite, pathStartsWith, picksHostCommand, readsAny } from "./host-choice-sites.ts";
import {
  type InvocationProgram,
  authoredInvocationSites,
  evaluateInvocationSite,
  sitesUnder,
} from "./invocation-sites.ts";
import { matrixItems } from "./matrix-items.ts";
import { applyToolingDefaults } from "./tooling-defaults.ts";

/** `unresolved` means a template picks the target, so only a run can tell. Undefined is no host code. */
export type HostReach = "host" | "unresolved" | undefined;

export interface ToolingHostSite {
  readonly kind: "tooling-command" | "tooling-var";
  readonly reach: "host" | "unresolved";
  /** Relative to the task: the step or variable, its command text, and its own selector if it has one. */
  readonly path: ValidationIssuePath;
  readonly command: ValidationIssuePath;
  readonly selector?: ValidationIssuePath;
}

/** A path a step gives a command that reads, writes or acts on what is there, as the step writes it. */
export interface EventHostPath {
  readonly kind: "file" | "folder";
  readonly field: readonly ["args" | "flags", string];
  readonly path: string;
}

/**
 * Where a path that an event step names really is, when that is not provably a file inside the project.
 * A `dangling` target does not exist yet, and nothing is known about an `unreadable` one. Only a folder is
 * ever `inside`, since a command acts on the app that is there and not on the project's own content.
 */
export type OutsideFile =
  | { readonly kind: "file" | "dangling"; readonly target: string }
  | { readonly kind: "inside"; readonly target: string }
  | { readonly kind: "unreadable" };

/** One entry for a path, by `eventPathKey`. A file without an entry stays inside the project. */
export type OutsideFiles = ReadonlyMap<string, OutsideFile>;

/** What an event step's `task:` or `command:` can name, after tooling defaults apply. */
export interface EventHostTargets {
  readonly tasks: Readonly<Record<string, ToolingTaskShape>>;
  readonly events: Readonly<Record<string, readonly { readonly index: number; readonly step: EventStep }[]>>;
  /** Canonical ids (`app:<name>`) of the scripts under `.lando/scripts/`. */
  readonly scriptIds: ReadonlySet<string>;
  /** From the disk, since the text of a path cannot show a link that leaves the project. */
  readonly outsideFiles: OutsideFiles;
  /** Whether an installed plugin has this command. Asked only for an `app:<name>` no task or script claims. */
  readonly isPluginCommand?: (id: string) => boolean;
}

interface EventCommandInput {
  readonly flags?: Readonly<Record<string, unknown>> | undefined;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly raw?: readonly string[] | undefined;
}

/** A `task:` or `command:` step whose templates a run has filled in. */
type ResolvedEventStep =
  | { readonly task: string; readonly command?: never }
  | (EventCommandInput & { readonly command: string; readonly task?: never });

/** One place an event step reaches the host. Every kind but `step` has an approval of its own. */
export type EventHostSite = { readonly reach: "host" | "unresolved" } & (
  | { readonly kind: "step" }
  | { readonly kind: "task"; readonly name: string }
  | { readonly kind: "script"; readonly id: string }
  | { readonly kind: "event"; readonly event: string; readonly index: number; readonly step: EventStep }
);

const strict = { onExcessProperty: "error" } as const;
const decodeTask = Schema.decodeUnknownResult(ToolingTaskInput);
const decodeDefaults = Schema.decodeUnknownResult(ToolingDefaultsShape);
const decodeEvent = Schema.decodeUnknownResult(EventStep);

export const isTemplated = (value: string) => value.includes("{{") || value.includes("${");

const targetReach = (service: string | undefined): HostReach => {
  if (service === undefined) return undefined;
  if (service === ":host") return "host";
  // `web-{{ flags.id }}` is a template too, but nothing it can produce is `:host`.
  const literal = service.split(/\{\{|\$\{/u, 1)[0] ?? "";
  return isTemplated(service) && ":host".startsWith(literal) ? "unresolved" : undefined;
};

/**
 * Whether a project `cmd` or `defer` step runs on the host. Only text decides that, after planning put the
 * project's values in: a run refuses a step whose expression picks `:host`, so such a step needs no approval.
 */
export const stepNamesHost = (step: EventStep): boolean =>
  typeof step !== "string" && "service" in step && step.service === ":host";

/** Planning may still turn a `service` into `:host`, unless the expression waits for a run. */
const stepReach = (service: string | undefined): HostReach => {
  const reach = targetReach(service);
  if (reach !== "unresolved") return reach;
  const template = parseLandofileValueEither(service ?? "", { filePath: "" });
  const waits =
    Result.isSuccess(template) &&
    ["event", "item", "key"].some((scope) => expressionScopeRoots(template.success).has(scope));
  return waits ? undefined : reach;
};

const strongest = (sites: readonly { readonly reach: "host" | "unresolved" }[]): HostReach =>
  (sites.find(({ reach }) => reach === "host") ?? sites[0])?.reach;

/** Each place a task runs, or may run, code on the host. */
export const toolingHostSites = (task: ToolingTaskShape): readonly ToolingHostSite[] => {
  const sites: ToolingHostSite[] = [];
  const add = (
    service: string | undefined,
    site: Pick<ToolingHostSite, "kind" | "path" | "command">,
  ): void => {
    const reach = targetReach(service ?? task.service);
    if (reach === undefined) return;
    sites.push({
      ...site,
      reach,
      ...(service === undefined ? {} : { selector: [...site.path, "service"] }),
    });
  };
  if (task.cmd !== undefined) add(undefined, { kind: "tooling-command", path: ["cmd"], command: ["cmd"] });
  for (const [index, step] of (task.cmds ?? []).entries()) {
    const path = ["cmds", index];
    if (typeof step === "string") add(undefined, { kind: "tooling-command", path, command: path });
    else add(step.service, { kind: "tooling-command", path, command: [...path, "cmd"] });
  }
  for (const [name, variable] of Object.entries(task.vars ?? {})) {
    if (typeof variable !== "object") continue;
    const path = ["vars", name];
    add(variable.service, { kind: "tooling-var", path, command: [...path, "sh"] });
  }
  return sites;
};

/** A step that can never run: `if: false`, or a loop over nothing. */
export const isInactiveEventStep = (step: EventStep): boolean => {
  if (typeof step === "string") return false;
  if (step.if === false) return true;
  const loop: unknown = "for" in step ? step.for : undefined;
  if (Array.isArray(loop)) return loop.length === 0;
  const matrix = isPlainRecord(loop) && isPlainRecord(loop.matrix) ? Object.values(loop.matrix) : [];
  return matrix.some((axis) => Array.isArray(axis) && axis.length === 0);
};

const commandApproval = (id: string): CommandApproval | undefined =>
  Object.hasOwn(EVENT_COMMAND_APPROVAL, id) ? EVENT_COMMAND_APPROVAL[id] : undefined;

/** The paths a step gives its command that an approval has to cover. */
export const eventHostPaths = (step: unknown): readonly EventHostPath[] => {
  if (!isPlainRecord(step) || typeof step.command !== "string") return [];
  const approval = commandApproval(step.command);
  if (typeof approval !== "object" || "except" in approval) return [];
  const named = (kind: EventHostPath["kind"], group: "args" | "flags", name: string | undefined) => {
    const values = step[group];
    const path = name === undefined || !isPlainRecord(values) ? undefined : values[name];
    return name === undefined || typeof path !== "string"
      ? []
      : [{ kind, field: [group, name], path } as const];
  };
  return [...named("file", "args", approval.outside), ...named("folder", "flags", approval.folder)];
};

/** The same text can name a file for one command and a folder for another. */
export const eventPathKey = ({ kind, path }: EventHostPath): string =>
  kind === "file" ? path : JSON.stringify([kind, path]);

/**
 * Whether nothing in the project can change which path an approved step's text produces. The `for` items
 * are part of that text, and `env` is the user's own environment. `event.*` holds the whole plan, so a
 * changed project file could name another path there without a new approval.
 */
export const eventPathIsSettled = (step: unknown, { path }: EventHostPath): boolean => {
  if (!isPlainRecord(step) || isTemplated(JSON.stringify(step.for ?? null))) return false;
  const template = parseLandofileValueEither(path, { filePath: "" });
  return Result.isSuccess(template) && expressionTouchesOnlyScopes(template.success, ["item", "key", "env"]);
};

/** A path outside the project, or one that may be. */
const mayLeaveProject = (path: unknown, outsideFiles: OutsideFiles): boolean =>
  path !== undefined &&
  (typeof path !== "string" ||
    outsideFiles.has(path) ||
    isTemplated(path) ||
    path.startsWith("~") ||
    isAbsolute(path) ||
    win32.parse(path).root !== "" ||
    path.split(/[\\/]/u).includes(".."));

/** Whether a listed command needs approval for more than the file it reads or writes. */
const choosesHostCode = (approval: CommandApproval, input: EventCommandInput): boolean => {
  if (typeof approval === "string") return approval === "always";
  if ("except" in approval) {
    const subcommand = input.args?.subcommand ?? "view";
    return (input.raw ?? []).length > 0 || !approval.except.some((name) => name === subcommand);
  }
  return (approval.flags ?? []).some((flag) => (input.flags?.[flag] ?? false) !== false);
};

/** Whether a listed command needs approval with this input. A value only a run can decide counts as set. */
const commandNeedsApproval = (
  approval: CommandApproval,
  input: EventCommandInput,
  outsideFiles: OutsideFiles,
): boolean =>
  choosesHostCode(approval, input) ||
  (typeof approval === "object" &&
    "outside" in approval &&
    approval.outside !== undefined &&
    ((input.raw ?? []).length > 0 || mayLeaveProject(input.args?.[approval.outside], outsideFiles)));

/** The items a written-out `for` repeats a step for. */
const loopItems = (step: EventStep | ResolvedEventStep): readonly unknown[] | undefined => {
  if (typeof step === "string" || !("for" in step) || step.for === undefined) return undefined;
  if ("matrix" in step.for && step.for.matrix !== undefined)
    return matrixItems(Object.entries(step.for.matrix));
  return Array.isArray(step.for) ? step.for : undefined;
};

/**
 * What a `task:` or `command:` written as an expression names, one for each item of the step's own loop.
 * Undefined when those items don't settle it, so only planning or a run can.
 */
const namesOfItems = (
  step: EventStep | ResolvedEventStep,
  site: HostChoiceSite,
): readonly string[] | undefined => {
  const names = loopItems(step)?.map((item, key) =>
    Result.try(() => evaluateInvocationSite({ ...site, id: "" }, { item, key })).pipe(Result.getOrUndefined),
  );
  return names?.every((name) => typeof name === "string" && !isTemplated(name)) === true
    ? [...new Set(names.map(String))]
    : undefined;
};

/**
 * Everything a project event step runs, or may run, on the host: its own command, the task or script it
 * names, and every hook that fires, in that order. The inventory, the approval grants, and the event
 * runner all read this one list.
 *
 * `task:` runs only the task's own steps. `command: app:<task>` also fires `pre-<task>` and
 * `post-<task>`, including for a task a service type adds, which `targets` may not hold.
 */
export const eventStepHostSites = (
  step: EventStep | ResolvedEventStep,
  targets: EventHostTargets,
  visited: ReadonlySet<string> = new Set(),
): readonly EventHostSite[] => {
  if (typeof step === "string") return [];
  if ("task" in step && step.task !== undefined) {
    const name = step.task;
    if (isTemplated(name)) return sitesOfItems(step, name, (task) => ({ task }), targets, visited);
    return Object.hasOwn(targets.tasks, name)
      ? taskSites(name, targets)
      : scriptSites(name.startsWith("app:") ? name : `app:${name}`, targets);
  }
  if ("command" in step && step.command !== undefined) {
    const id = step.command;
    if (isTemplated(id)) {
      const { flags, args, raw } = step;
      return sitesOfItems(step, id, (command) => ({ command, flags, args, raw }), targets, visited);
    }
    const listed = commandApproval(id);
    if (listed !== undefined)
      return commandNeedsApproval(listed, step, targets.outsideFiles)
        ? [{ kind: "step", reach: "host" }]
        : [];
    // Lando has no command without a colon in its id, so such a step fails instead of running.
    if (!id.startsWith("app:")) return id.includes(":") ? [{ kind: "step", reach: "host" }] : [];
    const name = id.slice("app:".length);
    if (visited.has(name) || targets.tasks[name]?.disabled === true) return [];
    if (!Object.hasOwn(targets.tasks, name)) {
      if (targets.scriptIds.has(id)) return scriptSites(id, targets);
      if (targets.isPluginCommand?.(id) === true) return [{ kind: "step", reach: "host" }];
    }
    const seen = new Set([...visited, name]);
    const hooks = (event: string) =>
      (Object.hasOwn(targets.events, event) ? (targets.events[event] ?? []) : []).flatMap(
        ({ index, step: hook }): readonly EventHostSite[] => {
          const sites = isInactiveEventStep(hook) ? [] : eventStepHostSites(hook, targets, seen);
          const reach = strongest(sites);
          return reach === undefined
            ? []
            : [
                { kind: "event", event, index, step: hook, reach },
                ...sites.filter(({ kind }) => kind !== "step"),
              ];
        },
      );
    return [...taskSites(name, targets), ...hooks(`pre-${name}`), ...hooks(`post-${name}`)];
  }
  const reach = stepReach("service" in step ? step.service : undefined);
  return reach === undefined ? [] : [{ kind: "step", reach }];
};

const sitesOfItems = (
  step: EventStep | ResolvedEventStep,
  text: string,
  named: (name: string) => ResolvedEventStep,
  targets: EventHostTargets,
  visited: ReadonlySet<string>,
): readonly EventHostSite[] => {
  const [site] = Result.getOrElse(
    Result.try(() => authoredInvocationSites(text, "")),
    () => [],
  );
  const names = site === undefined ? undefined : namesOfItems(step, site);
  return names === undefined
    ? [{ kind: "step", reach: "unresolved" }]
    : names.flatMap((name) => eventStepHostSites(named(name), targets, visited));
};

/** A field of a project event step that lets a run pick what the step runs on the host. */
export interface EventHostChoice {
  readonly event: string;
  readonly index: number;
  readonly path: ValidationIssuePath;
  readonly message: string;
  readonly suggestion: string;
}

type FieldChoice = {
  /** Relative to the step. */
  readonly path: ValidationIssuePath;
  readonly fix: string;
} & ({ readonly picks: string } | { readonly message: string });

export const HOST_BY_EXPRESSION =
  'An expression can\'t choose `":host"` when the step runs, because the project could change it without asking you.';
export const HOST_AS_TEXT = 'Write `service: ":host"` as text, in a step of its own.';

const NAME_BY_RUN =
  "Lando can only tell what this step runs when it runs, so you can't review it before you approve it.";
const NAME_AS_TEXT = "Write the name as text, or as `{{ item }}` with the names listed in `for`.";

const AS_TEXT = "Write it as text. To choose between values, add one step for each and select it with `if`.";
const DIR_FIX = "Write `dir` as text, and pass the `event.*` value to the command as an argument.";
const PATH_FIX = "Write `PATH` as text, and pass the `event.*` value to the command as an argument.";
const COMMAND_FIX =
  "Write the program, its `PATH`, and any file it redirects to as text, and put `event.*` values after them as arguments.";

/** The sites that set `PATH`, which picks the program a command names. `env` can be a map or a list. */
const pathSites = (sites: readonly HostChoiceSite[], prefix: ValidationIssuePath = []) =>
  sites.filter(({ path, template }) => {
    if (!pathStartsWith(path, [...prefix, "env"])) return false;
    const name = path[prefix.length + 1];
    const [first] = template.segments;
    return typeof name === "string"
      ? name.toUpperCase() === "PATH"
      : first?.kind === "LiteralSegment" && /^path=/iu.test(first.text);
  });

/** A script file, not a package script or a `bun` subcommand, which project files can point elsewhere. */
const isScriptPath = (value: string | undefined): boolean =>
  value !== undefined &&
  !isTemplated(value) &&
  !value.startsWith("-") &&
  /[\\/]|\.[cm]?[jt]sx?$/u.test(value);

/** The first `raw` value that is plain data for the script or package named before it, if any is. */
const firstDataArgument = (id: string, { args, raw }: EventCommandInput): number => {
  if (id === "meta:x") {
    const spec = args?.spec;
    return typeof spec === "string" && !isTemplated(spec) && !spec.startsWith("-")
      ? 0
      : Number.POSITIVE_INFINITY;
  }
  if (id !== "meta:bun") return Number.POSITIVE_INFINITY;
  const script = raw?.[0] === "run" ? 1 : 0;
  return isScriptPath(raw?.[script]) ? script + 1 : Number.POSITIVE_INFINITY;
};

const commandInputFix = (id: string): string =>
  id === "meta:bun"
    ? "Write the script path first and put `event.*` values after it."
    : id === "meta:x"
      ? "Write the package in `args.spec` and put `event.*` values in `raw`."
      : AS_TEXT;

/**
 * Where a host task lets one of `given` pick what it runs, relative to the task. A var computed from a
 * given value carries it on. `overrides` are vars the step sets, so the task's own text for them is unused.
 */
const taskChoice = (
  task: ToolingTaskShape,
  sites: readonly HostChoiceSite[],
  given: string,
  overrides: ReadonlySet<string>,
): ValidationIssuePath | undefined => {
  if (task.disabled === true) return undefined;
  const names = new Set([given]);
  const live = sites.filter(({ path }) => path[0] !== "vars" || !overrides.has(String(path[1])));
  for (let size = 0; size !== names.size; ) {
    size = names.size;
    for (const { path, template } of live)
      if (path[0] === "vars" && readsAny(template, names)) names.add(`vars.${String(path[1])}`);
  }
  const reads = (path: ValidationIssuePath) =>
    live.find((site) => pathStartsWith(site.path, path) && readsAny(site.template, names));
  for (const { kind, path, command, selector } of toolingHostSites(task)) {
    if (kind === "tooling-var" && overrides.has(String(path[1]))) continue;
    const step = path[0] === "cmds" ? task.cmds?.[Number(path[1])] : undefined;
    // A step's own `dir` replaces the task's, and a var with its own service doesn't get it.
    const inheritsDir =
      kind === "tooling-var" ? selector === undefined : typeof step !== "object" || step.dir === undefined;
    // Naming a service that can't be `:host` is not a choice between places, so it never gets here.
    const target =
      reads(selector ?? ["service"]) ??
      reads([...path, "dir"]) ??
      (inheritsDir ? reads(["dir"]) : undefined) ??
      reads([...command, 0]) ??
      [...pathSites(live, path), ...(kind === "tooling-var" ? [] : pathSites(live))].find((site) =>
        readsAny(site.template, names),
      );
    if (target !== undefined) return target.path;
    const text = live.find(
      (site) => site.path.length === command.length && pathStartsWith(site.path, command),
    );
    if (text !== undefined && picksHostCommand(text, names)) return text.path;
  }
  return undefined;
};

const fieldChoices = (
  step: EventStep,
  sites: readonly HostChoiceSite[],
  tasks: EventHostTargets["tasks"],
  taskSites: (name: string) => readonly HostChoiceSite[],
): readonly FieldChoice[] => {
  if (typeof step === "string" || isInactiveEventStep(step)) return [];
  const event = new Set(["event"]);
  const looped = sites.some(({ path, template }) => path[0] === "for" && readsAny(template, event));
  const names = looped ? new Set(["event", "item", "key"]) : event;
  const reading = (...fields: readonly string[]) =>
    sites.filter(({ path, template }) => fields.includes(String(path[0])) && readsAny(template, names));
  const refuse = (field: string, picks: string, fix: string): readonly FieldChoice[] =>
    reading(field).map(({ path }) => ({ path, picks, fix }));

  const throughTask = (
    name: string,
    given: (path: ValidationIssuePath) => string,
    overrides: ReadonlySet<string>,
    inputs: readonly HostChoiceSite[],
  ): readonly FieldChoice[] => {
    const task = Object.hasOwn(tasks, name) ? tasks[name] : undefined;
    if (task === undefined) return [];
    return inputs.flatMap(({ path }) => {
      const at = taskChoice(task, taskSites(name), given(path), overrides);
      return at === undefined
        ? []
        : [
            {
              path,
              picks: `what the task ${name} runs, at ${formatValidationIssuePath(["tooling", name, ...at])}`,
              fix: `Write it as text, or change the task ${name} to use it only as an argument.`,
            },
          ];
    });
  };

  /** The choices of a step whose name is an expression: one judgement for each name its items give. */
  const byName = (
    field: "task" | "command",
    named: (name: string) => EventStep,
  ): readonly FieldChoice[] | undefined => {
    const tainted = refuse(field, `the ${field}`, AS_TEXT);
    if (tainted.length > 0) return tainted;
    const site = sites.find(({ path }) => path.length === 1 && path[0] === field);
    if (site === undefined || !isTemplated(site.expression)) return undefined;
    const names = namesOfItems(step, site);
    if (names === undefined) return [{ path: [field], message: NAME_BY_RUN, fix: NAME_AS_TEXT }];
    const others = sites.filter((other) => other !== site);
    const found = names.flatMap((name) => fieldChoices(named(name), others, tasks, taskSites));
    return [...new Map(found.map((choice) => [JSON.stringify(choice.path), choice])).values()];
  };

  if ("task" in step && step.task !== undefined) {
    const judged = byName("task", (task) => ({ ...step, task }));
    if (judged !== undefined) return judged;
    const vars = new Set(Object.keys(step.vars ?? {}));
    // A task also sees the step's own `event`, `item` and `key`.
    const own = Object.hasOwn(tasks, step.task) ? tasks[step.task] : undefined;
    const direct = [...names].flatMap((name) => {
      const at = own === undefined ? undefined : taskChoice(own, taskSites(step.task), name, vars);
      return at === undefined ? [] : [at];
    })[0];
    return [
      ...(direct === undefined
        ? []
        : [
            {
              path: ["task"],
              picks: `what the task ${step.task} runs, at ${formatValidationIssuePath(["tooling", step.task, ...direct])}`,
              fix: `Change the task ${step.task} to use \`event.*\` only as an argument.`,
            },
          ]),
      ...throughTask(step.task, (path) => `vars.${String(path[1])}`, vars, reading("vars")),
    ];
  }

  if ("command" in step && step.command !== undefined) {
    const judged = byName("command", (command) => ({ ...step, command }));
    if (judged !== undefined) return judged;
    const id = step.command;
    if (id.startsWith("app:") && commandApproval(id) === undefined)
      return throughTask(
        id.slice("app:".length),
        ([field, key]) => (field === "raw" ? "raw" : `${String(field)}.${String(key)}`),
        new Set(),
        reading("flags", "args", "raw"),
      );
    const approval = commandApproval(id);
    // A file alone has a rule of its own, and leaves the other inputs as plain data.
    if (approval === undefined || !choosesHostCode(approval, step)) return [];
    const file = typeof approval === "object" && "outside" in approval ? approval.outside : undefined;
    const data = firstDataArgument(id, step);
    return reading("flags", "args", "raw").flatMap(({ path }) =>
      (path[0] === "args" && path[1] === file && file !== undefined) ||
      (path[0] === "raw" && typeof path[1] === "number" && path[1] >= data)
        ? []
        : [{ path, picks: `the input of ${id}`, fix: commandInputFix(id) }],
    );
  }

  if (!stepNamesHost(step)) {
    // A condition could still leave the item out, so only a run can judge a step that has one.
    const listed =
      step.if === undefined &&
      /^\{\{\s*item\s*\}\}$/u.test(step.service ?? "") &&
      Array.isArray(step.for) &&
      step.for.includes(":host");
    return listed ? [{ path: ["service"], message: HOST_BY_EXPRESSION, fix: HOST_AS_TEXT }] : [];
  }
  return [
    ...refuse("dir", "the command's folder", DIR_FIX),
    ...pathSites(sites)
      .filter(({ template }) => readsAny(template, names))
      .map(({ path }) => ({ path, picks: "where the command finds its program", fix: PATH_FIX })),
    ...sites
      .filter(({ path }) => (path[0] === "cmd" || path[0] === "defer") && path.length === 1)
      .filter((site) => picksHostCommand(site, names))
      .map(({ path }) => ({ path, picks: "the program or a redirect", fix: COMMAND_FIX })),
  ];
};

/**
 * Every place where a project event step lets `event.*` pick what runs on the host. `event.*` holds the
 * whole plan, which a project file or a container can change after the approval, so it may give an
 * approved step data but not choose what it runs. Lando refuses such a step instead of asking about it.
 *
 * `env` values and the arguments of approved text, such as `bash -c`, are data to that text. The check
 * needs compiled sites, since an approved command's own text may hold values planning froze into it.
 */
export const eventHostChoices = (
  { tasks, events }: Pick<EventHostTargets, "tasks" | "events">,
  sites: InvocationProgram,
): readonly EventHostChoice[] =>
  Object.entries(events).flatMap(([event, steps]) =>
    steps.flatMap(({ index, step }) =>
      fieldChoices(step, sitesUnder(sites, ["events", event, index]), tasks, (name) =>
        sitesUnder(sites, ["tooling", name]),
      ).map(({ path, fix, ...choice }) => {
        const at = ["events", event, index, ...path];
        return {
          event,
          index,
          path: at,
          message:
            "message" in choice
              ? choice.message
              : `\`event.*\` can't choose ${choice.picks} in a step that runs on your computer, because the project could change it after you approve the step.`,
          suggestion: fix,
        };
      }),
    ),
  );

/** Whether an event step reaches the host at all. */
export const eventStepHostReach = (step: EventStep, targets: EventHostTargets): HostReach =>
  strongest(eventStepHostSites(step, targets));

/** Lando refuses to run a disabled task from anywhere, so it reaches nothing. */
const taskSites = (name: string, { tasks }: EventHostTargets): readonly EventHostSite[] => {
  const task = Object.hasOwn(tasks, name) ? tasks[name] : undefined;
  const reach = task === undefined || task.disabled === true ? undefined : strongest(toolingHostSites(task));
  return reach === undefined ? [] : [{ kind: "task", name, reach }];
};

const scriptSites = (id: string, { scriptIds }: EventHostTargets): readonly EventHostSite[] =>
  scriptIds.has(id) ? [{ kind: "script", id, reach: "host" }] : [];

/** Command id of a script given by its path under any `.lando/scripts/` directory. */
export const projectScriptId = (path: string): string | undefined =>
  canonicalIdFromRelativePath(path.replaceAll("\\", "/").split(".lando/scripts/").at(-1) ?? path)?.id;

const entries = (value: unknown) => (isPlainRecord(value) ? Object.entries(value) : []);

/**
 * The tooling and event declarations of a composed document, decoded one by one. An entry without a
 * `task` or `step` could not be decoded, so nothing about where it runs is known.
 */
export const projectHostCode = (
  document: Readonly<Record<string, unknown>>,
  scripts: readonly string[],
  outsideFiles: OutsideFiles,
  known: {
    readonly isPluginCommand?: EventHostTargets["isPluginCommand"] | undefined;
  } = {},
) => {
  const defaults = decodeDefaults(document.toolingDefaults ?? {}, strict);
  const tooling = entries(document.tooling).map(([name, entry]) => {
    const own = Result.getOrUndefined(decodeTask(entry, strict));
    if (own === undefined || Result.isFailure(defaults)) return { name, entry };
    return { name, entry, own, task: applyToolingDefaults({ [name]: own }, defaults.success)?.[name] ?? own };
  });
  const events = entries(document.events).flatMap(([event, steps]) =>
    Array.isArray(steps)
      ? steps.map((entry: unknown, index) => {
          const step = Result.getOrUndefined(decodeEvent(entry, strict));
          return { event, index, entry, ...(step === undefined ? {} : { step }) };
        })
      : [],
  );
  const targets: EventHostTargets = {
    tasks: Object.fromEntries(
      tooling.flatMap(({ name, task }) => (task === undefined ? [] : [[name, task] as const])),
    ),
    events: Object.fromEntries(
      [...Map.groupBy(events, ({ event }) => event)].map(([event, declared]) => [
        event,
        declared.flatMap(({ index, step }) => (step === undefined ? [] : [{ index, step }])),
      ]),
    ),
    scriptIds: new Set(scripts.flatMap((path) => projectScriptId(path) ?? [])),
    outsideFiles,
    ...(known.isPluginCommand === undefined ? {} : { isPluginCommand: known.isPluginCommand }),
  };
  return { defaultsValid: Result.isSuccess(defaults), tooling, events, targets };
};
