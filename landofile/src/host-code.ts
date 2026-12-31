import { isAbsolute, win32 } from "node:path";
import { canonicalJson } from "@lando/sdk/digest";
import {
  expressionScopeMemberPaths,
  expressionScopeRoots,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  EventStep,
  ToolingDefaultsShape,
  ToolingStepShape,
  ToolingTaskInput,
  ToolingTaskShape,
  ToolingVarSh,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { canonicalIdFromRelativePath } from "./bun-sh-identity.ts";
import { replaceSiteValue } from "./compiled-sites.ts";
import { type CommandApproval, EVENT_COMMAND_APPROVAL } from "./event-commands.ts";
import {
  type InvocationProgram,
  type InvocationSite,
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

/** What an event step's `task:` or `lando:` can name, after tooling defaults apply. */
export interface EventHostTargets {
  readonly tasks: Readonly<Record<string, ToolingTaskShape>>;
  readonly events: Readonly<Record<string, readonly { readonly index: number; readonly step: EventStep }[]>>;
  /** The document's compiled expressions. Without them, a name written as an expression is `unresolved`. */
  readonly sites?: InvocationProgram | undefined;
  /** Whether a script under `.lando/scripts/` has this id (`app:<name>`). Asked only when no task claims it. */
  readonly isScript: (id: string) => boolean;
  /** From the disk, since the text of a path cannot show a link that leaves the project. */
  readonly outsideFiles: OutsideFiles;
  /** Whether an installed plugin has this command. Asked only for an `app:<name>` no task or script claims. */
  readonly isPluginCommand?: (id: string) => boolean;
  /** Whether steps of this event get `event.*`. The `pre-` and `post-` hooks of a task don't. */
  readonly hasData?: (event: string) => boolean;
}

/** Where a document declares an event step, which is also where `targets.sites` has its expressions. */
export type EventStepPlace = readonly [section: "events" | "hostEvents", event: string, index: number];

interface EventCommandInput {
  readonly flags?: Readonly<Record<string, unknown>> | undefined;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly raw?: readonly string[] | undefined;
}

/** A `task:` or `lando:` step whose templates a run has filled in. */
export type ResolvedEventStep =
  | { readonly task: string; readonly lando?: never }
  | (EventCommandInput & { readonly lando: string; readonly task?: never });

/** One place an event step reaches the host. Every kind but `step` has an approval of its own. */
export type EventHostSite = { readonly reach: "host" | "unresolved" } & (
  | { readonly kind: "step" }
  /** A command whose only need for approval is a file that is, or may be, outside the project. */
  | { readonly kind: "file" }
  | { readonly kind: "task"; readonly name: string }
  | { readonly kind: "script"; readonly id: string }
  | { readonly kind: "event"; readonly event: string; readonly index: number; readonly step: EventStep }
);

const strict = { onExcessProperty: "error" } as const;
const decodeTask = Schema.decodeUnknownResult(ToolingTaskInput);
const decodeDefaults = Schema.decodeUnknownResult(ToolingDefaultsShape);
const decodeEvent = Schema.decodeUnknownResult(EventStep);
const decodeToolingEnv = Schema.decodeUnknownResult(ToolingTaskShape.fields.env);
const decodeDefaultVars = Schema.decodeUnknownResult(ToolingDefaultsShape.fields.vars);

export const isTemplated = (value: string) => value.includes("{{") || value.includes("${");

const targetReach = (service: string | undefined): HostReach => {
  if (service === undefined) return undefined;
  if (service === ":host") return "host";
  // `web-{{ flags.id }}` is a template too, but nothing it can produce is `:host`. A `{{-` tag drops the
  // space before it.
  const literal = service.split(/\{\{|\$\{/u, 1)[0]?.trimEnd() ?? "";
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

const isTaskCommand = Schema.is(ToolingTaskShape.fields.cmd);
const isStepCommand = Schema.is(ToolingStepShape.fields.cmd);
const isVariableCommand = Schema.is(ToolingVarSh.fields.sh);

const walkToolingHostSites = (
  task: Partial<Record<"service" | "cmd" | "cmds" | "vars", unknown>>,
  proof?: { readonly defaultsService: unknown },
): readonly ToolingHostSite[] => {
  const sites: ToolingHostSite[] = [];
  // A malformed explicit selector is not absent and must never inherit a host target.
  const targetOf = (owner: { readonly service?: unknown } | undefined, fallback: unknown): unknown =>
    proof !== undefined && owner !== undefined && Object.hasOwn(owner, "service")
      ? owner.service
      : (owner?.service ?? fallback);
  const taskTarget = targetOf(task, proof?.defaultsService);
  const add = (
    owner: { readonly service?: unknown } | undefined,
    site: Pick<ToolingHostSite, "kind" | "path" | "command">,
  ): void => {
    const target = targetOf(owner, taskTarget);
    if (typeof target !== "string") return;
    const reach = targetReach(target);
    if (reach === undefined) return;
    sites.push({
      ...site,
      reach,
      ...(owner?.service === undefined ? {} : { selector: [...site.path, "service"] }),
    });
  };
  if (task.cmd !== undefined && (proof === undefined || isTaskCommand(task.cmd)))
    add(undefined, { kind: "tooling-command", path: ["cmd"], command: ["cmd"] });
  const steps: readonly unknown[] = Array.isArray(task.cmds) ? task.cmds : [];
  for (const [index, step] of steps.entries()) {
    const path = ["cmds", index];
    const command = isPlainRecord(step) ? step.cmd : step;
    if (proof !== undefined && (!isStepCommand(command) || !command.trim())) continue;
    if (typeof step === "string") add(undefined, { kind: "tooling-command", path, command: path });
    else if (isPlainRecord(step)) add(step, { kind: "tooling-command", path, command: [...path, "cmd"] });
  }
  for (const [name, variable] of Object.entries(isPlainRecord(task.vars) ? task.vars : {})) {
    if (!isPlainRecord(variable) || (proof !== undefined && !isVariableCommand(variable.sh))) continue;
    const path = ["vars", name];
    add(variable, { kind: "tooling-var", path, command: [...path, "sh"] });
  }
  return sites;
};

// Even a malformed sibling value tells us which name the task overrides.
// A malformed collection leaves its inherited settings undecidable.
const unshadowedDefaults = (defaults: Readonly<Record<string, unknown>>, own: unknown) => {
  if (own === undefined) return defaults;
  if (!isPlainRecord(own)) return undefined;
  return Object.fromEntries(Object.entries(defaults).filter(([key]) => !Object.hasOwn(own, key)));
};

const environmentOverrides = (value: unknown) =>
  Array.isArray(value) ? Result.getOrElse(decodeToolingEnv(value, strict), () => null) : value;

/** Decode and compare task-wide defaults once, even when many host steps inherit them. */
const inheritedToolingSettings = (
  task: Readonly<Record<string, unknown>>,
  defaults: Readonly<Record<string, unknown>>,
) => {
  const steps: readonly unknown[] = Array.isArray(task.cmds) ? task.cmds : [];
  const env = decodeToolingEnv(defaults.env === undefined ? {} : defaults.env, strict);
  const vars = decodeDefaultVars(defaults.vars === undefined ? {} : defaults.vars, strict);
  const inheritedEnv = Result.isSuccess(env)
    ? unshadowedDefaults(env.success, environmentOverrides(task.env))
    : undefined;
  const inheritedVars = Result.isSuccess(vars) ? unshadowedDefaults(vars.success, task.vars) : undefined;
  const envKey = inheritedEnv === undefined ? undefined : canonicalJson(inheritedEnv);
  const varsKey = inheritedVars === undefined ? undefined : canonicalJson(inheritedVars);

  return (site: ToolingHostSite) => {
    const [group, index] = site.path;
    const entry = group === "cmds" && typeof index === "number" ? steps[index] : undefined;
    const step = isPlainRecord(entry) ? entry : undefined;
    const settings: Record<string, string> = {};
    // An explicit selector on a shell variable resets the task directory.
    if (site.kind === "tooling-command" || site.selector === undefined) {
      const dir = step?.dir !== undefined ? step.dir : task.dir !== undefined ? task.dir : defaults.dir;
      if (dir === undefined || (typeof dir === "string" && !isTemplated(dir)))
        settings.dir = canonicalJson(dir ?? null);
    }
    if (site.kind === "tooling-command") {
      if (varsKey !== undefined) settings.vars = varsKey;
      if (step?.env !== undefined && inheritedEnv !== undefined) {
        const remaining = unshadowedDefaults(inheritedEnv, environmentOverrides(step.env));
        if (remaining !== undefined) settings.env = canonicalJson(remaining);
      } else if (envKey !== undefined) settings.env = envKey;
    }
    return { path: site.path, settings };
  };
};

/** Confirmed sites contribute offline comparison facts, never an event-dispatch target. */
export const inspectOfflineToolingSettings = (document: Readonly<Record<string, unknown>>, name: string) => {
  if (!isPlainRecord(document.tooling) || !Object.hasOwn(document.tooling, name)) return [];
  const entry = document.tooling[name];
  const task = typeof entry === "string" ? Result.getOrUndefined(decodeTask(entry, strict)) : entry;
  const defaults = document.toolingDefaults === undefined ? {} : document.toolingDefaults;
  if (!isPlainRecord(task) || !isPlainRecord(defaults)) return [];
  if (task.disabled !== undefined && task.disabled !== false) return [];
  return walkToolingHostSites(task, { defaultsService: defaults.service })
    .filter(({ reach }) => reach === "host")
    .map(inheritedToolingSettings(task, defaults));
};

/** Each place a decoded task runs, or may run, code on the host. */
export const toolingHostSites = (task: ToolingTaskShape): readonly ToolingHostSite[] =>
  walkToolingHostSites(task);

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

/** Every path that some listed command takes. */
const ANY_PATH = [
  ["file", "args", "file"],
  ["folder", "flags", "from-path"],
  ["folder", "flags", "root"],
] as const;

/** The paths a step gives its command that an approval has to cover. A templated command may be any. */
export const eventHostPaths = (step: unknown): readonly EventHostPath[] => {
  if (!isPlainRecord(step) || typeof step.lando !== "string") return [];
  const approval = commandApproval(step.lando);
  const names = isTemplated(step.lando)
    ? ANY_PATH
    : typeof approval !== "object" || "except" in approval
      ? []
      : [["file", "args", approval.outside] as const, ["folder", "flags", approval.folder] as const];
  return names.flatMap(([kind, group, name]) => {
    const values = step[group];
    const path = name === undefined || !isPlainRecord(values) ? undefined : values[name];
    return name === undefined || typeof path !== "string" ? [] : [{ kind, field: [group, name], path }];
  });
};

/** The same text can name a file for one command and a folder for another. */
export const eventPathKey = ({ kind, path }: EventHostPath): string =>
  kind === "file" ? path : JSON.stringify([kind, path]);

/**
 * Whether nothing in the project can change which path an approved step's text produces. The `for` items
 * are part of that text, and `env` is the user's own environment. Only the text is read here, so a value
 * from the project never counts, even one the approval covers.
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

/** Why a listed command needs approval with this input. A value only a run can decide counts as set. */
const commandSites = (
  approval: CommandApproval,
  input: EventCommandInput,
  outsideFiles: OutsideFiles,
): readonly EventHostSite[] => {
  if (choosesHostCode(approval, input)) return [{ kind: "step", reach: "host" }];
  if (typeof approval === "string" || "except" in approval || approval.outside === undefined) return [];
  // `raw` can name a file too, and nothing follows that one to where it leads.
  if ((input.raw ?? []).length > 0) return [{ kind: "step", reach: "host" }];
  return mayLeaveProject(input.args?.[approval.outside], outsideFiles)
    ? [{ kind: "file", reach: "host" }]
    : [];
};

/** Whether an expression reads only the item and the values that planning stored with it. */
const readsOnlyItem = ({ template }: InvocationSite): boolean => {
  const { paths, analyzable } = expressionScopeMemberPaths(template, "services");
  return (
    expressionTouchesOnlyScopes(template, ["item", "key", "services"]) &&
    analyzable &&
    paths.every(([member]) => member === "__invocationCaptures")
  );
};

/**
 * What a field written as an expression says, one text for each item of the step's own loop, computed as
 * the run will. A step without event data has nothing left to wait for, so its `event.*` is missing here as
 * it is there. Undefined when only the run can tell.
 */
export const valuesOfItems = (
  step: EventStep | ResolvedEventStep,
  field: "task" | "lando" | "service",
  sites: InvocationProgram,
  hasData: boolean,
): readonly string[] | undefined => {
  const site = sites.find(({ path }) => path[0] === field);
  if (site === undefined || typeof step === "string" || (hasData && !readsOnlyItem(site))) return undefined;
  const values = Result.try(() => {
    const loop: unknown = sites
      .filter(({ path }) => path[0] === "for" && !hasData)
      .reduce<unknown>(
        (value, part) => replaceSiteValue(value, part.path.slice(1), evaluateInvocationSite(part, {})),
        "for" in step ? step.for : undefined,
      );
    if (loop === undefined) return [evaluateInvocationSite(site, {})];
    if (isTemplated(JSON.stringify(loop))) return [];
    const matrix =
      isPlainRecord(loop) && isPlainRecord(loop.matrix) ? Object.entries(loop.matrix) : undefined;
    const items = matrix?.every((axis): axis is [string, unknown[]] => Array.isArray(axis[1]))
      ? matrixItems(matrix)
      : loop;
    return Array.isArray(items) ? items.map((item, key) => evaluateInvocationSite(site, { item, key })) : [];
  }).pipe(Result.getOrElse(() => []));
  return values.length > 0 && values.every((name) => typeof name === "string" && !isTemplated(name))
    ? [...new Set(values.map(String))]
    : undefined;
};

/**
 * Everything a project event step runs, or may run, on the host: its own command, the task or script it
 * names, and every hook that fires, in that order. The inventory, the approval grants, and the event
 * runner all read this one list.
 *
 * `task:` runs only the task's own steps. `lando: app:<task>` also fires `pre-<task>` and
 * `post-<task>`, including for a task a service type adds, which `targets` may not hold.
 *
 * `at` is where the step is declared, for a name written as an expression. A step whose templates a run has
 * filled in needs none.
 */
export const eventStepHostSites = (
  step: EventStep | ResolvedEventStep,
  targets: EventHostTargets,
  at?: EventStepPlace,
  visited: ReadonlySet<string> = new Set(),
): readonly EventHostSite[] => {
  const named = (field: "task" | "lando", resolve: (name: string) => ResolvedEventStep) => {
    const own = at === undefined ? [] : sitesUnder(targets.sites ?? [], at);
    const hasData = at !== undefined && targets.hasData?.(at[1]) !== false;
    return (
      valuesOfItems(step, field, own, hasData)?.flatMap((name) =>
        eventStepHostSites(resolve(name), targets, undefined, visited),
      ) ?? [{ kind: "step", reach: "unresolved" } as const]
    );
  };
  if (typeof step === "string") return [];
  if ("task" in step && step.task !== undefined) {
    const name = step.task;
    if (isTemplated(name)) return named("task", (task) => ({ task }));
    return Object.hasOwn(targets.tasks, name)
      ? taskSites(name, targets)
      : scriptSites(name.startsWith("app:") ? name : `app:${name}`, targets);
  }
  if ("lando" in step && step.lando !== undefined) {
    const id = step.lando;
    if (isTemplated(id)) {
      const { flags, args, raw } = step;
      return named("lando", (lando) => ({ lando, flags, args, raw }));
    }
    const listed = commandApproval(id);
    if (listed !== undefined) return commandSites(listed, step, targets.outsideFiles);
    // Lando has no command without a colon in its id, so such a step fails instead of running.
    if (!id.startsWith("app:")) return id.includes(":") ? [{ kind: "step", reach: "host" }] : [];
    const name = id.slice("app:".length);
    if (visited.has(name) || targets.tasks[name]?.disabled === true) return [];
    if (!Object.hasOwn(targets.tasks, name)) {
      if (targets.isScript(id)) return scriptSites(id, targets);
      if (targets.isPluginCommand?.(id) === true) return [{ kind: "step", reach: "host" }];
    }
    const seen = new Set([...visited, name]);
    const hooks = (event: string) =>
      (Object.hasOwn(targets.events, event) ? (targets.events[event] ?? []) : []).flatMap(
        ({ index, step: hook }): readonly EventHostSite[] => {
          const reached = isInactiveEventStep(hook)
            ? []
            : eventStepHostSites(hook, targets, ["events", event, index], seen);
          const reach = strongest(reached);
          return reach === undefined
            ? []
            : [
                { kind: "event", event, index, step: hook, reach },
                ...reached.filter(({ kind }) => kind !== "step" && kind !== "file"),
              ];
        },
      );
    return [...taskSites(name, targets), ...hooks(`pre-${name}`), ...hooks(`post-${name}`)];
  }
  const reach = stepReach("service" in step ? step.service : undefined);
  return reach === undefined ? [] : [{ kind: "step", reach }];
};

/** Whether an event step reaches the host at all. */
export const eventStepHostReach = (
  step: EventStep,
  targets: EventHostTargets,
  at?: EventStepPlace,
): HostReach => strongest(eventStepHostSites(step, targets, at));

/**
 * The host code an event step has: its own command, a task with any part on the host, or a script or
 * command that is not a task. The rule on event data covers such a step, and the whole task. Lint, planning
 * and the run ask only this. A file outside the project is no host code, and hooks are steps of their own.
 */
export const eventStepHostCode = (
  step: EventStep | ResolvedEventStep,
  { tasks, isScript, sites }: Pick<EventHostTargets, "tasks" | "isScript" | "sites">,
  at?: EventStepPlace,
): readonly EventHostSite[] =>
  eventStepHostSites(step, { tasks, isScript, sites, events: {}, outsideFiles: new Map() }, at).filter(
    ({ kind }) => kind !== "file",
  );

/** Lando refuses to run a disabled task from anywhere, so it reaches nothing. */
const taskSites = (name: string, { tasks }: EventHostTargets): readonly EventHostSite[] => {
  const task = Object.hasOwn(tasks, name) ? tasks[name] : undefined;
  const reach = task === undefined || task.disabled === true ? undefined : strongest(toolingHostSites(task));
  return reach === undefined ? [] : [{ kind: "task", name, reach }];
};

const scriptSites = (id: string, { isScript }: EventHostTargets): readonly EventHostSite[] =>
  isScript(id) ? [{ kind: "script", id, reach: "host" }] : [];

/** Command id of a script given by its path under any `.lando/scripts/` directory. */
export const projectScriptId = (path: string): string | undefined =>
  canonicalIdFromRelativePath(path.replaceAll("\\", "/").split(".lando/scripts/").at(-1) ?? path)?.id;

const entries = (value: unknown) => (isPlainRecord(value) ? Object.entries(value) : []);

/**
 * The tooling and event declarations of a composed document, decoded one by one. An entry without a
 * `task` or `step` could not be decoded and cannot be used for event dispatch.
 */
export const projectHostCode = (
  document: Readonly<Record<string, unknown>>,
  scripts: readonly string[],
  outsideFiles: OutsideFiles,
  known: {
    readonly isPluginCommand?: EventHostTargets["isPluginCommand"] | undefined;
    readonly sites?: InvocationProgram | undefined;
    readonly hasData?: EventHostTargets["hasData"] | undefined;
    readonly onUndecodableTask?: ((name: string, reachesHost: boolean) => void) | undefined;
  } = {},
) => {
  const defaults = decodeDefaults(document.toolingDefaults ?? {}, strict);
  const defaultsService = isPlainRecord(document.toolingDefaults)
    ? document.toolingDefaults.service
    : undefined;
  const tooling = entries(document.tooling).map(([name, entry]) => {
    const own = Result.getOrUndefined(decodeTask(entry, strict));
    if (own === undefined || Result.isFailure(defaults)) {
      if (known.onUndecodableTask !== undefined) {
        const task = own ?? (isPlainRecord(entry) ? entry : undefined);
        known.onUndecodableTask(
          name,
          task !== undefined &&
            (task.disabled === undefined || task.disabled === false) &&
            walkToolingHostSites(task, { defaultsService }).some(({ reach }) => reach === "host"),
        );
      }
      return { name, entry };
    }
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
  const scriptIds = new Set(scripts.flatMap((path) => projectScriptId(path) ?? []));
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
    isScript: (id) => scriptIds.has(id),
    outsideFiles,
    sites: known.sites,
    ...(known.hasData === undefined ? {} : { hasData: known.hasData }),
    ...(known.isPluginCommand === undefined ? {} : { isPluginCommand: known.isPluginCommand }),
  };
  return { defaultsValid: Result.isSuccess(defaults), tooling, events, targets };
};
