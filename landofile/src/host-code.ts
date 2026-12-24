import { isAbsolute, win32 } from "node:path";
import { expressionTouchesOnlyScopes, parseLandofileValueEither } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  EventStep,
  ToolingDefaultsShape,
  ToolingTaskInput,
  type ToolingTaskShape,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { canonicalIdFromRelativePath } from "./bun-sh-identity.ts";
import { type CommandApproval, EVENT_COMMAND_APPROVAL } from "./event-commands.ts";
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

/**
 * Where a file that an event step names really is, when that is not provably inside the project.
 * A `dangling` target does not exist yet, and nothing is known about an `unreadable` one.
 */
export type OutsideFile =
  | { readonly kind: "file" | "dangling"; readonly target: string }
  | { readonly kind: "unreadable" };

/** Keyed by the path as the step writes it. A path without an entry stays inside the project. */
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

const isTemplated = (value: string) => value.includes("{{") || value.includes("${");

const targetReach = (service: string | undefined): HostReach => {
  if (service === undefined) return undefined;
  if (service === ":host") return "host";
  // `web-{{ flags.id }}` is a template too, but nothing it can produce is `:host`.
  const literal = service.split(/\{\{|\$\{/u, 1)[0] ?? "";
  return isTemplated(service) && ":host".startsWith(literal) ? "unresolved" : undefined;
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

/** The path a step gives a command that moves data to or from a file, as the step writes it. */
export const eventFilePath = (step: unknown): string | undefined => {
  if (!isPlainRecord(step) || typeof step.command !== "string" || !isPlainRecord(step.args)) return undefined;
  const approval = commandApproval(step.command);
  const argument = typeof approval === "object" && "outside" in approval ? approval.outside : undefined;
  const path = argument === undefined ? undefined : step.args[argument];
  return typeof path === "string" ? path : undefined;
};

/**
 * Whether nothing in the project can change which path an approved step's text produces. The `for` items
 * are part of that text, and `env` is the user's own environment. `event.*` holds the whole plan, so a
 * changed project file could name another path there without a new approval.
 */
export const eventFileIsSettled = (step: unknown): boolean => {
  const path = eventFilePath(step);
  if (path === undefined || !isPlainRecord(step) || isTemplated(JSON.stringify(step.for ?? null)))
    return false;
  const template = parseLandofileValueEither(path, { filePath: "" });
  return Result.isSuccess(template) && expressionTouchesOnlyScopes(template.success, ["item", "key", "env"]);
};

/** Where a step's file leaves the project. A template can name any file, so it has no one target. */
export const eventOutsideFile = (step: unknown, outsideFiles: OutsideFiles): OutsideFile | undefined => {
  const path = eventFilePath(step);
  return path === undefined || isTemplated(path) ? undefined : outsideFiles.get(path);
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

/** Whether a listed command needs approval with this input. A value only a run can decide counts as set. */
const commandNeedsApproval = (
  approval: CommandApproval,
  input: EventCommandInput,
  outsideFiles: OutsideFiles,
): boolean => {
  if (typeof approval === "string") return approval === "always";
  if ("except" in approval) {
    const subcommand = input.args?.subcommand ?? "view";
    return (input.raw ?? []).length > 0 || !approval.except.some((name) => name === subcommand);
  }
  return (
    (approval.flags ?? []).some((flag) => (input.flags?.[flag] ?? false) !== false) ||
    (approval.outside !== undefined &&
      ((input.raw ?? []).length > 0 || mayLeaveProject(input.args?.[approval.outside], outsideFiles)))
  );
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
    if (isTemplated(name)) return [{ kind: "step", reach: "unresolved" }];
    return Object.hasOwn(targets.tasks, name)
      ? taskSites(name, targets)
      : scriptSites(name.startsWith("app:") ? name : `app:${name}`, targets);
  }
  if ("command" in step && step.command !== undefined) {
    const id = step.command;
    if (isTemplated(id)) return [{ kind: "step", reach: "unresolved" }];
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
  const reach = targetReach("service" in step ? step.service : undefined);
  return reach === undefined ? [] : [{ kind: "step", reach }];
};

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
 * `task` or `step` could not be decoded, so nothing about where it runs is known. `known.contributed` holds
 * the tasks the project's service types add, when the caller has resolved them.
 */
export const projectHostCode = (
  document: Readonly<Record<string, unknown>>,
  scripts: readonly string[],
  outsideFiles: OutsideFiles,
  known: {
    readonly contributed?: Readonly<Record<string, ToolingTaskShape>> | undefined;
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
    tasks: {
      ...known.contributed,
      ...Object.fromEntries(
        tooling.flatMap(({ name, task }) => (task === undefined ? [] : [[name, task] as const])),
      ),
    },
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
