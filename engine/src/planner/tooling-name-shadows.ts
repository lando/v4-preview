import type {
  AppPlan,
  CommandAliasesShape,
  LandoCommandWarning,
  ValidationIssueSource,
} from "@lando/sdk/schema";
import { builtInCommandAliases, builtInCommandIds } from "../composition.ts";
import { reservedTopLevelAliasOwner } from "../operations/reserved-aliases.ts";
import { type ToolingTaskSet, toolingTaskSetForPlan } from "./effective-tooling.ts";
import { reservedEventCollisions } from "./event-names.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import { enabledToolingEntries } from "./tooling-composition.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/** A tooling task that a built-in command answers for instead. */
interface ToolingNameShadow {
  readonly task: string;
  /** The built-in command that runs instead of the task. */
  readonly command: string;
  /**
   * `built-in-command-id`: the built-in owns the task's own `app:<task>` id, so no alias setting
   * reaches the task. `built-in-alias`: a built-in alias takes the bare name; `app:<task>` still runs it.
   */
  readonly reason: "built-in-command-id" | "built-in-alias";
  readonly source: ValidationIssueSource | undefined;
  readonly message: string;
  readonly suggestion: string;
}

/** True when `lando <token>` still reaches the built-in alias under this app's alias policy. */
const builtInAliasActive = (policy: CommandAliasesShape | undefined, token: string): boolean =>
  policy?.enabled !== false &&
  !(policy?.disabled ?? []).includes(token) &&
  !Object.hasOwn(policy?.custom ?? {}, token);

/**
 * Enabled tasks a built-in command shadows, checked against the built-in ids and aliases the host
 * installed. Reserved names are skipped: lint and planning already reject them as errors.
 */
const toolingNameShadows = (
  tooling: ToolingTaskSet,
  policy: CommandAliasesShape | undefined,
): ReadonlyArray<ToolingNameShadow> => {
  const ids = new Set(builtInCommandIds());
  // Flag spellings such as -v are Lando's own flags: `commandAliases` can't disable or remap them.
  const aliases = new Map(builtInCommandAliases().filter(([alias]) => !alias.startsWith("-")));
  const internal = new Set(tooling.internalNames);
  return enabledToolingEntries(tooling.tasks).flatMap(([name]): ToolingNameShadow[] => {
    if (
      internal.has(name) ||
      reservedTopLevelAliasOwner(name) !== undefined ||
      reservedEventCollisions(name).length > 0
    )
      return [];
    const id = `app:${name}`;
    const aliasOwner = aliases.get(name);
    const bareOwner = aliasOwner !== undefined && builtInAliasActive(policy, name) ? aliasOwner : undefined;
    const serviceTypeId = tooling.provenance[name]?.serviceTypeId;
    const claimant =
      serviceTypeId === undefined ? `Tooling task ${name}` : `Service type ${serviceTypeId} task ${name}`;
    const source = toolingIssueSource(tooling.provenance, name, []);
    const rename =
      serviceTypeId === undefined
        ? `Rename tooling task ${name}`
        : `Set tooling.${name}: false to drop service type ${serviceTypeId}'s task and redefine it under another name`;
    if (ids.has(id)) {
      const runs =
        bareOwner === undefined
          ? `lando ${id} runs the built-in ${id} command`
          : bareOwner === id
            ? `lando ${name} and lando ${id} run the built-in ${id} command`
            : `lando ${name} runs the built-in ${bareOwner} command and lando ${id} runs the built-in ${id} command`;
      return [
        {
          task: name,
          command: id,
          reason: "built-in-command-id",
          source,
          message: `${claimant} is shadowed: ${runs}.`,
          suggestion: `${rename}. Its command id ${id} belongs to the built-in command, so commandAliases can't give it to the task.`,
        },
      ];
    }
    if (bareOwner === undefined) return [];
    return [
      {
        task: name,
        command: bareOwner,
        reason: "built-in-alias",
        source,
        message: `${claimant} is shadowed: lando ${name} runs the built-in ${bareOwner} command. The task runs only as lando ${id}.`,
        suggestion: `${rename}, map the name to the task with commandAliases.custom.${name}: ${id}, or add ${name} to commandAliases.disabled so lando ${name} stops running ${bareOwner}.`,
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
): ReadonlyArray<PlannerIssue & { readonly severity: "warning" }> =>
  toolingNameShadows(resolution.toolingResolution, resolution.landofile.commandAliases).map((shadow) => ({
    rule: "landofile.tooling",
    reason: shadow.reason,
    severity: "warning",
    path: ["tooling", shadow.task],
    message: shadow.message,
    suggestion: shadow.suggestion,
    ...(shadow.source === undefined ? {} : { source: shadow.source }),
  }));

/** Cache refresh warnings for shadowed tasks in a plan. */
export const toolingNameShadowWarnings = (
  plan: AppPlan,
  policy: CommandAliasesShape | undefined,
): ReadonlyArray<LandoCommandWarning> =>
  toolingNameShadows(toolingTaskSetForPlan(plan), policy).map((shadow) => ({
    code: "LANDO_TOOLING_SHADOWED",
    message: shadow.message,
    remediation: shadow.suggestion,
    context: {
      path:
        shadow.source !== undefined && "file" in shadow.source ? shadow.source.file : plan.metadata.source,
      task: shadow.task,
      command: shadow.command,
    },
  }));
