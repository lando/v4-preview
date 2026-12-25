import {
  type AppPlanBase,
  ConfigLintRule,
  type LandoCommandWarning,
  type PluginManifest,
  type ValidationIssueSource,
} from "@lando/sdk/schema";
import type { CommandAliasPolicy } from "../commands/alias-policy.ts";
import { type CommandNamespace, type CommandOwner, resolveCommandNamespace } from "../commands/ownership.ts";
import { pluginCommandClaims } from "../commands/plugin-command-claims.ts";
import {
  type ToolingShadow,
  type ToolingShadowReason,
  toolingShadow,
} from "../commands/tooling-reachability.ts";
import { builtInCommandFacts } from "../composition.ts";
import { type ToolingTaskSet, toolingTaskSetForPlan } from "./effective-tooling.ts";
import { reservedEventCollisions } from "./event-names.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import { enabledToolingEntries } from "./tooling-composition.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/** A tooling task that some other command, or the dispatcher, answers for instead. */
interface ToolingNameShadow {
  readonly task: string;
  /** What runs instead: a command id, or the dispatcher token itself. */
  readonly command: string;
  readonly reason: ToolingShadowReason;
  readonly source: ValidationIssueSource | undefined;
  readonly message: string;
  readonly suggestion: string;
}

interface ShadowWords {
  readonly name: string;
  readonly id: string;
  readonly claimant: string;
  readonly rename: string;
  readonly reaches: string;
}

const ownerLabel = (owner: CommandOwner): string => {
  switch (owner.source) {
    case "built-in":
      return `the built-in ${owner.id} command`;
    case "plugin":
      return `the ${owner.pluginName} plugin's ${owner.id} command`;
    case "tooling":
      return `tooling command ${owner.id}`;
    default:
      return owner satisfies never;
  }
};

/** Message and fix for one shadow; each reason names only fixes that reach the task. */
const describe = (
  shadow: ToolingShadow,
  namespace: CommandNamespace,
  words: ShadowWords,
): Pick<ToolingNameShadow, "command" | "message" | "suggestion"> => {
  const { name, id, claimant, rename, reaches } = words;
  const command = shadow.winner?.id ?? name;
  const runs = shadow.winner === undefined ? "" : ownerLabel(shadow.winner);
  switch (shadow.reason) {
    case "built-in-command-id": {
      const bare = namespace.lookup(name);
      const bareOwner = bare.kind === "command" ? bare.owner : undefined;
      const said =
        bareOwner === undefined
          ? `lando ${id} runs ${runs}`
          : bareOwner.id === id
            ? `lando ${name} and lando ${id} run ${runs}`
            : `lando ${name} runs ${ownerLabel(bareOwner)} and lando ${id} runs ${runs}`;
      return {
        command,
        message: `${claimant} is shadowed: ${said}.`,
        suggestion: `${rename}. Its command id ${id} belongs to the built-in command, so commandAliases can't give it to the task.`,
      };
    }
    case "built-in-alias":
      return {
        command,
        message: `${claimant} is shadowed: lando ${name} runs ${runs}. ${reaches}`,
        suggestion: `${rename}, map the name to the task with commandAliases.custom.${name}: ${id}, or add ${name} to commandAliases.disabled so lando ${name} stops running ${command}.`,
      };
    case "built-in-command-name":
      return {
        command,
        message: `${claimant} is shadowed: ${name} is the id of ${runs}, so lando ${name} runs it. ${reaches}`,
        suggestion: `${rename}, or run it as lando ${id}. A built-in command id can't be remapped.`,
      };
    case "plugin-command-id":
      return {
        command,
        message: `${claimant} is shadowed: ${name} is the id of ${runs}, so lando ${name} runs it. ${reaches}`,
        suggestion: `${rename}, or run it as lando ${id}.`,
      };
    case "custom-alias":
      return {
        command,
        message: `${claimant} is shadowed: commandAliases.custom.${name} makes lando ${name} run ${runs}. ${reaches}`,
        suggestion: `Remove or change commandAliases.custom.${name}, or ${rename.charAt(0).toLowerCase()}${rename.slice(1)}.`,
      };
    case "reserved-token":
      return {
        command,
        message: `${claimant} is shadowed: Lando reads ${name} itself, so lando ${name} ${shadow.winner === undefined ? "never runs the task" : `runs ${runs}`}. ${reaches}`,
        suggestion: `${rename}. ${name} belongs to Lando, so commandAliases can't free it.`,
      };
    case "namespace-head":
      return {
        command,
        message: `${claimant} is shadowed: ${name} names a Lando command namespace${shadow.winner === undefined ? "" : ` and runs ${runs}`}, so lando ${name} never runs the task. ${reaches}`,
        suggestion: `${rename}. ${name} belongs to Lando, so commandAliases can't free it.`,
      };
    default:
      return shadow.reason satisfies never;
  }
};

/**
 * Enabled tasks that lose a spelling, from the same namespace dispatch reads. Reserved names and
 * tasks whose bracket events are reserved are skipped: lint and planning already reject them.
 */
const toolingNameShadows = (
  tooling: ToolingTaskSet,
  policy: CommandAliasPolicy | undefined,
  manifests: ReadonlyArray<PluginManifest>,
): ReadonlyArray<ToolingNameShadow> => {
  const namespace = resolveCommandNamespace({
    builtIns: builtInCommandFacts(),
    tooling: Object.keys(tooling.tasks).map((name) => ({
      id: `app:${name}`,
      sourceKind: "tooling" as const,
    })),
    plugins: pluginCommandClaims(manifests),
    policy,
  });
  const internal = new Set(tooling.internalNames);
  return enabledToolingEntries(tooling.tasks).flatMap(([name]): ToolingNameShadow[] => {
    if (internal.has(name) || reservedEventCollisions(name).length > 0) return [];
    const shadow = toolingShadow(namespace, name);
    if (shadow === undefined) return [];
    const id = `app:${name}`;
    const serviceTypeId = tooling.provenance[name]?.serviceTypeId;
    const words = {
      name,
      id,
      claimant:
        serviceTypeId === undefined ? `Tooling task ${name}` : `Service type ${serviceTypeId} task ${name}`,
      rename:
        serviceTypeId === undefined
          ? `Rename tooling task ${name}`
          : `Set tooling.${name}: false to drop service type ${serviceTypeId}'s task and redefine it under another name`,
      reaches: `The task runs only as ${shadow.reachable.map((token) => `lando ${token}`).join(" or ")}.`,
    };
    return [
      {
        task: name,
        reason: shadow.reason,
        source: toolingIssueSource(tooling.provenance, name, []),
        ...describe(shadow, namespace, words),
      },
    ];
  });
};

/**
 * Lint findings for shadowed tasks, located at each task's `tooling` entry. A task's name is known
 * even when one of its values failed to resolve, so blocked sites don't hide these.
 */
export const toolingNameShadowIssues = (
  resolution: ResolvedLandofile,
  policy: CommandAliasPolicy | undefined,
): ReadonlyArray<PlannerIssue & { readonly severity: "warning" }> =>
  toolingNameShadows(resolution.toolingResolution, policy, resolution.manifests).map((shadow) => ({
    rule: ConfigLintRule.LandofileTooling,
    reason: shadow.reason,
    severity: "warning",
    path: ["tooling", shadow.task],
    message: shadow.message,
    suggestion: shadow.suggestion,
    ...(shadow.source === undefined ? {} : { source: shadow.source }),
  }));

/** Cache refresh warnings for shadowed tasks in a plan, under the effective alias policy. */
export const toolingNameShadowWarnings = (
  plan: AppPlanBase,
  policy: CommandAliasPolicy | undefined,
  manifests: ReadonlyArray<PluginManifest>,
): ReadonlyArray<LandoCommandWarning> =>
  toolingNameShadows(toolingTaskSetForPlan(plan), policy, manifests).map((shadow) => ({
    code: "LANDO_TOOLING_SHADOWED",
    message: shadow.message,
    remediation: shadow.suggestion,
    context: {
      path:
        shadow.source !== undefined && "file" in shadow.source ? shadow.source.file : plan.metadata.source,
      task: shadow.task,
      command: shadow.command,
      reason: shadow.reason,
    },
  }));
