import type { BunShellScriptInspection } from "@lando/landofile/bun-sh-discovery";
import { isInactiveEventStep } from "@lando/landofile/host-code";
import { type LandofileProvenance, provenanceOf } from "@lando/landofile/provenance";
import { getLandofileValueSource, pathsOverlap } from "@lando/landofile/validation";
import {
  type AppPlan,
  type AppPlanBase,
  type EventStep,
  type LandoCommandWarning,
  type LoadScopedLandofile,
  type PluginManifest,
  type ToolingTaskShape,
  type ValidationIssuePath,
  closestKeys,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import {
  type EventCommandClaims,
  closestEventCommands,
  eventCommandOwner,
} from "../commands/event-command-owner.ts";
import {
  REENTRY_REMEDIATION,
  approveStepAdvice,
  eventCommandRefusal,
  reenteredEvent,
} from "../commands/event-command-policy.ts";
import { pluginCommandClaims } from "../commands/plugin-command-claims.ts";
import { type RecordedCommandSpec, builtInCommandFacts, builtInEventCommands } from "../composition.ts";
import { isTeardownPreEvent } from "../operations/event-step-availability.ts";
import { serviceNames, unknownServiceText } from "../tooling/service-target.ts";
import { commandWaitsForRun, compileEventStepLeaf } from "../tooling/step-compiler.ts";
import { type EffectiveTooling, toolingTaskSetForPlan } from "./effective-tooling.ts";
import {
  type EventInputFinding,
  type InputReason,
  commandInputFindings,
  taskInputFindings,
} from "./event-command-inputs.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { bracketDisabled } from "./event-step-reach.ts";
import { type HostShellSite, isDynamic } from "./host-shell-issues.ts";
import { invocationAuthorityForPlan } from "./invocation-authority.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import { skippedServiceVariants } from "./skipped-variants.ts";
import { enabledToolingEntries } from "./tooling-composition.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

export type TargetReason =
  | "unknown-service"
  | "unknown-task"
  | "unknown-command"
  | "disabled-task"
  | "refused-command"
  | "needs-yes"
  | InputReason;

/** An event step, tooling task, or page that names something the run would refuse. */
export type TargetIssue = PlannerIssue & {
  readonly reason: TargetReason;
  readonly severity: "error" | "warning";
  readonly suggestion: string;
  readonly target: string;
};

interface ServiceTargets {
  readonly names: readonly string[];
  /** False when no plan was made, so services that plugins add are missing from `names`. */
  readonly complete: boolean;
}

/** What a task or script name runs, as far as an event step has to know. */
type TaskTarget = Pick<ToolingTaskShape, "disabled" | "destructive">;

/** What a run compares targets with. */
interface TargetScope {
  /** Undefined when the app's services are unknown, so no service target is judged. */
  readonly services: ServiceTargets | undefined;
  readonly tasks: EffectiveTooling;
  /** `.bun.sh` scripts by task name. Undefined when they could not be listed. */
  readonly scripts: ReadonlyMap<string, TaskTarget> | undefined;
  /** False when a service type did not resolve, so the tasks it contributes are missing. */
  readonly tasksComplete: boolean;
  readonly commands: Omit<EventCommandClaims, "taskNames"> & {
    /** Plugin commands that ask before every run. */
    readonly pluginAsks: ReadonlySet<string>;
    /** What a command accepts, for each command that records it. */
    readonly inputs: ReadonlyMap<string, RecordedCommandSpec>;
  };
  /** Tasks the Landofile itself declares, so their declaration is what a run reads. */
  readonly authoredTasks: ReadonlySet<string>;
  readonly provenance: LandofileProvenance | undefined;
  readonly sites: readonly HostShellSite[];
  readonly blocked: readonly ValidationIssuePath[] | undefined;
}

interface ProjectEventStep {
  readonly event: string;
  readonly index: number;
  readonly step: EventStep;
}

/** The scripts a `task:` or `lando:` step can run, broken ones included: they still hold their name. */
const scriptTargets = (inspection: BunShellScriptInspection): TargetScope["scripts"] => {
  if (inspection.problems.some((problem) => problem.io === true)) return undefined;
  return new Map<string, TaskTarget>([
    ...inspection.problems.flatMap(({ id }): [string, TaskTarget][] =>
      id === undefined ? [] : [[id.slice("app:".length), {}]],
    ),
    ...inspection.scripts.map(({ name, frontMatter }): [string, TaskTarget] => [name, frontMatter]),
  ]);
};

/** What an event step can name, from command metadata only: no plugin command module is loaded. */
const commandTargets = (
  manifests: readonly PluginManifest[],
  inputs: ReadonlyMap<string, RecordedCommandSpec>,
): TargetScope["commands"] => ({
  inputs,
  builtIns: builtInCommandFacts(),
  plugins: pluginCommandClaims(manifests),
  pluginAsks: new Set(
    // The first plugin to declare an id runs it.
    [
      ...Map.groupBy(
        manifests.flatMap((manifest) => manifest.contributes?.commands ?? []),
        ({ id }) => id,
      ),
    ].flatMap(([id, [winner]]) => (winner?.destructive === true ? [id] : [])),
  ),
});

const TARGET_KINDS = {
  "landofile.event": "step",
  "landofile.tooling": "task",
  "landofile.page": "page",
} as const;

const serviceIssue = (
  scope: TargetScope,
  target: {
    readonly rule: keyof typeof TARGET_KINDS;
    readonly name: string;
    readonly path: ValidationIssuePath;
    readonly source: PlannerIssue["source"];
    /** Why the run goes on in spite of the bad name. Undefined when it fails. */
    readonly tolerated?: string | undefined;
  },
): TargetIssue[] => {
  const { rule, name, path, source, tolerated } = target;
  const { services } = scope;
  if (services === undefined || services.names.includes(name)) return [];
  const where = formatValidationIssuePath(path);
  // Nothing but `lando open <name>` reads a page, so a bad one never fails a run.
  const page = rule === "landofile.page";
  const text = unknownServiceText(
    { name, path: where, ...(page && services.names.length === 0 ? { edit: `Change ${where}` } : {}) },
    services.names,
  );
  const skipped = skippedServiceVariants(scope.provenance, name);
  return [
    {
      rule,
      reason: "unknown-service",
      severity: !page && services.complete && tolerated === undefined ? "error" : "warning",
      path,
      target: name,
      message: [
        text.message,
        ...(skipped === undefined ? [] : [skipped.text]),
        ...(tolerated === undefined ? [] : [tolerated]),
        ...(services.complete
          ? []
          : ["Final planning did not run, so Lando couldn't check services that plugins add."]),
      ].join(" "),
      suggestion:
        skipped === undefined
          ? text.remediation
          : `Define the service unconditionally, or put this ${TARGET_KINDS[rule]} in a variant with the same condition. ${text.remediation}`,
      ...(source === undefined ? {} : { source }),
    },
  ];
};

/** Tooling `service:` values of enabled tasks: only those a run of the task would use. */
const toolingServiceIssues = (
  scope: TargetScope,
  tooling: ResolvedLandofile["toolingResolution"],
  events: ResolvedLandofile["landofile"]["events"],
): readonly TargetIssue[] => {
  const found = enabledToolingEntries(tooling.tasks).flatMap(([name, task]) => {
    const own = tooling.beforeDefaults[name];
    const check = (
      relative: ValidationIssuePath,
      service: string | undefined,
      inherited: boolean,
      tolerated?: string,
    ) => {
      // `:host` and `:<flag>` are not service names; the declaration checks judge a missing flag.
      if (service === undefined || service.startsWith(":")) return [];
      const effective = ["tooling", name, ...relative];
      const path = inherited ? ["toolingDefaults", ...relative] : effective;
      if (
        [effective, path].some(
          (candidate) => isDynamic(scope.sites, candidate) || pathIsBlocked(scope.blocked, candidate),
        )
      )
        return [];
      const source = toolingIssueSource(tooling.provenance, name, relative);
      return serviceIssue(scope, { rule: "landofile.tooling", name: service, path, source, tolerated }).map(
        (issue) => ({ key: JSON.stringify([service, source ?? path]), issue }),
      );
    };
    const vars = Object.entries(task.vars ?? {}).flatMap(([key, value]) =>
      typeof value === "object" ? [{ key, service: value.service }] : [],
    );
    const taskUsesService =
      task.cmd !== undefined ||
      (task.cmds ?? []).some((step) => typeof step === "string" || step.service === undefined) ||
      vars.some(({ service }) => service === undefined);
    const bracketLeaves = [`pre-${name}` as const, `post-${name}` as const].flatMap((event) =>
      (events?.[event] ?? []).flatMap((step, index) => {
        const leaf = compileEventStepLeaf(step, index);
        return leaf.kind === "cmd" && leaf.service === undefined && !isInactiveEventStep(step) ? [leaf] : [];
      }),
    );
    const tolerated =
      !taskUsesService && bracketLeaves.every(({ ignoreError }) => ignoreError)
        ? "Only event steps with `ignoreError: true` use it, so the failure is hidden."
        : undefined;
    return [
      ...(taskUsesService || bracketLeaves.length > 0
        ? check(["service"], task.service, own?.service === undefined, tolerated)
        : []),
      ...(task.cmds ?? []).flatMap((step, index) =>
        typeof step === "string" ? [] : check(["cmds", index, "service"], step.service, false),
      ),
      ...vars.flatMap(({ key, service }) =>
        check(["vars", key, "service"], service, !Object.hasOwn(own?.vars ?? {}, key)),
      ),
    ];
  });
  // Tasks that inherit one bad value share its location, so it is one finding: the worst one.
  return [...Map.groupBy(found, ({ key }) => key).values()].flatMap((same) => {
    const worst = same.find(({ issue }) => issue.severity === "error") ?? same[0];
    return worst === undefined ? [] : [worst.issue];
  });
};

/** What `task:` runs: the tooling task with that exact name, else a script by its name or its id. */
const taskTarget = (
  scope: TargetScope,
  task: string,
): { readonly kind: "task" | "script"; readonly name: string; readonly known: TaskTarget } | undefined => {
  const authored = Object.hasOwn(scope.tasks, task) ? scope.tasks[task] : undefined;
  if (authored !== undefined) return { kind: "task", name: task, known: authored };
  const name = task.replace(/^app:/u, "");
  const script = scope.scripts?.get(name);
  return script === undefined ? undefined : { kind: "script", name, known: script };
};

/** Whether the Landofile shows all of the task's input declaration. */
const declaresInput = (scope: TargetScope, name: string): boolean =>
  scope.authoredTasks.has(name) &&
  ["flags", "args", "arguments", "wrapper", "destructive"].every((field) => {
    const path = ["tooling", name, field];
    return !isDynamic(scope.sites, path) && !pathIsBlocked(scope.blocked, path);
  });

/** The run refuses a `yes` it cannot read before it asks whether the step approves its command. */
const refusesConsent = (findings: readonly EventInputFinding[]): boolean =>
  findings.some(({ reason, target }) => reason === "input-type" && target === "yes");

const eventStepIssues = (scope: TargetScope, entry: ProjectEventStep): readonly TargetIssue[] => {
  const { event, index, step } = entry;
  if (typeof step === "string" || bracketDisabled(scope.tasks, event)) return [];
  const at = ["events", event, index];
  const literal = (field: string) =>
    !isDynamic(scope.sites, [...at, field]) && !pathIsBlocked(scope.blocked, [...at, field]);
  const leaf = compileEventStepLeaf(step, index);
  const issueAt = (
    reason: TargetReason,
    relative: ValidationIssuePath,
    target: string,
    text: {
      /** Follows the path directly. */
      readonly message: string;
      readonly suggestion: string;
      /** Whether `ignoreError` hides this failure. It never hides a run that nobody approved. */
      readonly ignorable: boolean;
      /** Why the run may accept this after all. Undefined when it is sure to refuse it. */
      readonly doubt?: string | undefined;
    },
  ): TargetIssue[] => {
    const hidden = text.ignorable && leaf.ignoreError;
    const path = [...at, ...relative];
    // Missing input has no line of its own, so it is located at what should hold it.
    const source = [path, path.slice(0, -1), [...at, "lando"]]
      .map((candidate) => getLandofileValueSource(scope.provenance, candidate))
      .find((candidate) => candidate !== undefined);
    return [
      {
        rule: "landofile.event",
        reason,
        severity: hidden || text.doubt !== undefined ? "warning" : "error",
        path,
        target,
        message: `${formatValidationIssuePath(path)}${text.message}${text.doubt === undefined ? "" : ` ${text.doubt}`}${hidden ? " `ignoreError: true` hides the failure." : ""}`,
        suggestion: text.suggestion,
        ...(source === undefined ? {} : { source }),
      },
    ];
  };
  const issue = (
    reason: TargetReason,
    field: "task" | "lando",
    target: string,
    text: Parameters<typeof issueAt>[3],
  ) => issueAt(reason, [field], target, { ...text, message: ` ${text.message}` });
  const inputIssues = (findings: readonly EventInputFinding[], ignorable: boolean, doubt?: string) =>
    findings.flatMap(({ reason, path, target, message, suggestion }) =>
      issueAt(reason, path, target, { message: `: ${message}`, suggestion, ignorable, doubt }),
    );
  const needsApproval = (field: "task" | "lando", target: string, label: string): TargetIssue[] =>
    !literal("flags") || ("flags" in step && step.flags?.yes === true)
      ? []
      : issue("needs-yes", field, target, {
          message: `runs ${label} without approving it, so the step fails.`,
          suggestion: approveStepAdvice(),
          ignorable: false,
        });
  /** A known task or script the run still refuses. */
  const refused = (
    field: "task" | "lando",
    target: string,
    { kind, name, known }: NonNullable<ReturnType<typeof taskTarget>>,
  ): TargetIssue[] => {
    const label = `${kind} ${name}`;
    if (known.disabled === true)
      return issue("disabled-task", field, target, {
        message: `runs ${label}, which is disabled, so the step fails.`,
        suggestion: `Enable ${label}, or remove this step.`,
        ignorable: true,
      });
    return known.destructive === true
      ? needsApproval(field, target, `${label}, which is marked destructive: true,`)
      : [];
  };
  const skippedTask = (name: string) => scope.provenance?.skippedTooling?.includes(name) === true;
  const variantText = {
    message: "A variant that defines it is off.",
    suggestion: "Define the task unconditionally, or put this step in a variant with the same condition.",
  };
  switch (leaf.kind) {
    case "cmd": {
      const path = [...at, "service"];
      if (leaf.service === undefined || leaf.service === ":host" || isInactiveEventStep(step)) return [];
      return literal("service")
        ? serviceIssue(scope, {
            rule: "landofile.event",
            name: leaf.service,
            path,
            source: getLandofileValueSource(scope.provenance, path),
            ...(leaf.ignoreError
              ? {
                  tolerated: isTeardownPreEvent(event)
                    ? "Lando skips the step with a warning."
                    : "`ignoreError: true` hides the failure.",
                }
              : {}),
          })
        : [];
    }
    case "task": {
      const { task } = leaf;
      if (!literal("task") || isInactiveEventStep(step)) return [];
      const known = taskTarget(scope, task);
      if (known !== undefined) return refused("task", task, known);
      if (!scope.tasksComplete || scope.scripts === undefined) return [];
      const names = [...new Set([...Object.keys(scope.tasks), ...scope.scripts.keys()])].sort();
      const bare = task.replace(/^app:/u, "");
      const [guess] = names.includes(bare) ? [bare] : closestKeys(task, names, undefined, 1);
      const off = skippedTask(task);
      return issue("unknown-task", "task", task, {
        message: `names task ${task}, but this app has no such task.${off ? ` ${variantText.message}` : ""}`,
        suggestion: off
          ? variantText.suggestion
          : guess !== undefined
            ? `Did you mean "${guess}"?`
            : names.length === 0
              ? `Declare tooling task ${task}, or remove this step.`
              : `Use one of: ${names.join(", ")}.`,
        ignorable: true,
      });
    }
    case "command": {
      const { command } = leaf;
      if (!literal("lando")) return [];
      const sites = scope.sites
        .filter(({ path }) => at.every((part, position) => path[position] === part))
        .map(({ path, template }) => ({ path: path.slice(at.length), template }));
      // The run checks a command id and its input before the first step, unless an expression is in them.
      const waits = commandWaitsForRun(sites);
      if (waits && isInactiveEventStep(step)) return [];
      const claims = {
        ...scope.commands,
        taskNames: [...Object.keys(scope.tasks), ...(scope.scripts?.keys() ?? [])],
      };
      const builtIns = builtInEventCommands();
      const refusal = eventCommandRefusal(command, builtIns);
      if (refusal !== undefined)
        return issue("refused-command", "lando", command, {
          message: `names command ${command}, which an event step cannot run. ${refusal.message}`,
          suggestion: refusal.remediation,
          ignorable: waits,
        });
      const owner = eventCommandOwner(command, claims);
      if (owner !== undefined) {
        const hidden = [
          ...sites.filter((site) => commandWaitsForRun([site])).map(({ path }) => path),
          ...(scope.blocked ?? []).flatMap((path) => (pathsOverlap(path, at) ? [path.slice(at.length)] : [])),
        ];
        const inputSpec = owner === "tooling" ? undefined : scope.commands.inputs.get(command);
        const inputFindings = inputSpec === undefined ? [] : commandInputFindings(inputSpec, leaf, hidden);
        const lastSeen = inputSpec?.lastSeen === true;
        const refusedInput = inputIssues(
          inputFindings,
          waits,
          lastSeen ? `Checked against what Lando last saw of ${command}.` : undefined,
        );
        if (isInactiveEventStep(step)) return refusedInput;
        if (
          owner === "built-in" &&
          builtIns.isPreview?.(command, leaf.flags) &&
          !hidden.some((path) => pathsOverlap(path, ["flags", "dry-run"]))
        )
          return refusedInput;
        if (reenteredEvent({ command, flags: leaf.flags, tasks: scope.tasks }, [event]) !== undefined)
          return [
            ...refusedInput,
            ...issue("refused-command", "lando", command, {
              message: `runs ${command}, which starts ${event} again, so the step fails.`,
              suggestion: REENTRY_REMEDIATION,
              ignorable: false,
            }),
          ];
        const known = owner === "tooling" ? taskTarget(scope, command.slice("app:".length)) : undefined;
        if (known !== undefined) {
          const found =
            known.kind === "task" &&
            known.known.disabled !== true &&
            hidden.length === 0 &&
            declaresInput(scope, known.name)
              ? taskInputFindings(known.name, scope.tasks[known.name] ?? {}, leaf)
              : [];
          return [
            ...(refusesConsent(found) ? [] : refused("lando", command, known)),
            // The run reads a task's input only when it reaches the step.
            ...inputIssues(found, true),
          ];
        }
        const asks = owner === "plugin" ? scope.commands.pluginAsks : builtIns.asks;
        return [
          ...refusedInput,
          ...(asks.has(command) && (lastSeen || !refusesConsent(inputFindings))
            ? needsApproval("lando", command, `${command}, which is destructive,`)
            : []),
        ];
      }
      // Only an `app:<name>` id can belong to a task or script that is not known yet.
      if (command.startsWith("app:") && (!scope.tasksComplete || scope.scripts === undefined)) return [];
      const close = closestEventCommands(command, claims);
      const off = command.startsWith("app:") && skippedTask(command.slice("app:".length));
      return issue("unknown-command", "lando", command, {
        message: `names command ${command}, but Lando has no command with that id.${off ? ` ${variantText.message}` : ""}`,
        suggestion: off
          ? variantText.suggestion
          : close.length === 0
            ? "Use a command's full id, such as app:info. Run `lando help --all` to list commands."
            : `Did you mean ${close.map((id) => `"${id}"`).join(" or ")}?`,
        ignorable: waits,
      });
    }
    default:
      return leaf satisfies never;
  }
};

/**
 * Lint findings for event steps, tooling tasks, and pages whose literal target a run would refuse.
 * Planning-time refusals are validated separately. With a `plan`, its services are the ones a run
 * accepts. Without one, services that plugins add are unknown, so a missing service is only a warning.
 */
export const targetIssues = (
  resolution: ResolvedLandofile,
  facts: {
    readonly plan: AppPlanBase | undefined;
    readonly scripts: BunShellScriptInspection;
    readonly sites: readonly HostShellSite[];
    readonly inputs: ReadonlyMap<string, RecordedCommandSpec>;
  },
): readonly TargetIssue[] => {
  const { landofile, blocked, toolingResolution } = resolution;
  const authored = [...new Set([...Object.keys(landofile.services ?? {}), ...resolution.unavailable.keys()])];
  const servicesUnknown = blocked?.some((path) => path.length === 1 && path[0] === "services") ?? false;
  const scope: TargetScope = {
    services:
      facts.plan !== undefined
        ? { names: serviceNames(facts.plan.services), complete: true }
        : servicesUnknown
          ? undefined
          : { names: authored.sort(), complete: false },
    tasks: toolingResolution.tasks,
    scripts: scriptTargets(facts.scripts),
    tasksComplete: resolution.unavailable.size === 0 && !pathIsBlocked(blocked, ["tooling"]),
    commands: commandTargets(resolution.manifests, facts.inputs),
    authoredTasks: new Set(Object.keys(landofile.tooling ?? {})),
    provenance: resolution.provenance,
    sites: facts.sites,
    blocked,
  };
  return [
    ...Object.entries(landofile.events ?? {}).flatMap(([event, steps]) =>
      (steps ?? []).flatMap((step, index) => eventStepIssues(scope, { event, index, step })),
    ),
    ...toolingServiceIssues(scope, toolingResolution, landofile.events),
    ...Object.entries(landofile.pages ?? {}).flatMap(([name, page]) =>
      typeof page === "string"
        ? []
        : serviceIssue(scope, {
            rule: "landofile.page",
            name: page.service,
            path: ["pages", name, "service"],
            source: undefined,
          }),
    ),
  ];
};

/** Cache refresh warnings for the plan's project event steps whose target the run would refuse. */
export const eventTargetWarnings = (
  plan: AppPlan,
  facts: {
    readonly landofile: LoadScopedLandofile;
    readonly manifests: readonly PluginManifest[];
    readonly scripts: BunShellScriptInspection;
    readonly inputs: ReadonlyMap<string, RecordedCommandSpec>;
  },
): readonly LandoCommandWarning[] => {
  const scope: TargetScope = {
    services: { names: serviceNames(plan.services), complete: true },
    tasks: toolingTaskSetForPlan(plan).tasks,
    scripts: scriptTargets(facts.scripts),
    tasksComplete: true,
    commands: commandTargets(facts.manifests, facts.inputs),
    authoredTasks: new Set(Object.keys(facts.landofile.document.tooling ?? {})),
    provenance: provenanceOf(facts.landofile),
    sites: invocationAuthorityForPlan(plan)?.sites ?? [],
    blocked: undefined,
  };
  return Object.entries(plan.events ?? {}).flatMap(([event, entries]) =>
    entries.flatMap(({ source: declared, sourceIndex: index, step }) =>
      declared === "host"
        ? []
        : eventStepIssues(scope, { event, index, step }).map(
            ({ message, suggestion, source, target, reason }) => ({
              code: "LANDO_EVENT_TARGET_INVALID",
              message,
              remediation: suggestion,
              context: {
                path: source !== undefined && "file" in source ? source.file : plan.metadata.source,
                event,
                index: String(index),
                target,
                reason,
              },
            }),
          ),
    ),
  );
};
