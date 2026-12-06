import { suggestionForUnknownKey } from "@lando/sdk/schema";
import { reservedToolingNameOwner } from "../commands/ownership.ts";
import { reservedToolingNameConflict } from "../operations/reserved-aliases.ts";
import { reservedEventCollisions, validEventNames } from "./event-names.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import { type PlannerIssue, attributePlannerIssue } from "./resolved-validation.ts";
import { enabledToolingEntries } from "./tooling-composition.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/**
 * `commandAliases` entries that name a reserved built-in name (`run`, `scratch`, `scratch:*`, `init`,
 * `create`): no alias setting remaps or disables one, so the Landofile may not ask to.
 */
const reservedCommandAliasIssues = (resolution: ResolvedLandofile): ReadonlyArray<PlannerIssue> => {
  const { custom, disabled } = resolution.landofile.commandAliases ?? {};
  const issue = (path: readonly (string | number)[], message: string, suggestion: string) =>
    attributePlannerIssue(resolution.provenance, {
      rule: "landofile.tooling",
      reason: "reserved-alias",
      path,
      message,
      suggestion,
    });
  return [
    ...Object.keys(custom ?? {}).flatMap((alias) => {
      const owner = reservedToolingNameOwner(alias);
      return owner === undefined
        ? []
        : [
            issue(
              ["commandAliases", "custom", alias],
              `commandAliases.custom.${alias} can't remap ${alias}, which belongs to the built-in ${owner} command.`,
              `Remove commandAliases.custom.${alias}; no commandAliases setting remaps or disables ${alias}.`,
            ),
          ];
    }),
    ...(disabled ?? []).flatMap((alias, index) => {
      const owner = reservedToolingNameOwner(alias);
      return owner === undefined
        ? []
        : [
            issue(
              ["commandAliases", "disabled", index],
              `commandAliases.disabled can't disable ${alias}, which belongs to the built-in ${owner} command.`,
              `Remove ${alias} from commandAliases.disabled; no commandAliases setting remaps or disables ${alias}.`,
            ),
          ];
    }),
  ];
};

export const toolingAndEventIssues = (resolution: ResolvedLandofile): ReadonlyArray<PlannerIssue> => {
  const { landofile } = resolution;
  const { blocked } = resolution;
  const { tasks: effectiveTooling, provenance, internalNames } = resolution.toolingResolution;
  const internal = new Set(internalNames);
  const issues: PlannerIssue[] = [...reservedCommandAliasIssues(resolution)];
  for (const [name] of enabledToolingEntries(effectiveTooling)) {
    if (internal.has(name) || pathIsBlocked(blocked, ["tooling", name])) continue;
    const serviceTypeId = provenance[name]?.serviceTypeId;
    const source = toolingIssueSource(provenance, name, []);
    const issue = (message: string, suggestion: string): PlannerIssue => ({
      rule: "landofile.tooling",
      path: ["tooling", name],
      message,
      suggestion,
      ...(source === undefined ? {} : { source }),
    });
    const conflict = reservedToolingNameConflict(name, serviceTypeId);
    if (conflict !== undefined) issues.push(issue(conflict.message, conflict.remediation));
    const collisions = reservedEventCollisions(name);
    if (collisions.length > 0) {
      const claimant = serviceTypeId === undefined ? "Tooling task" : `Service type ${serviceTypeId} task`;
      issues.push(
        issue(
          `${claimant} ${name} would bind ${collisions.join(" and ")}, which Lando reserves for its own app and remote sync events.`,
          serviceTypeId === undefined
            ? `Rename tooling task ${name}.`
            : `Set tooling.${name}: false in the Landofile to drop service type ${serviceTypeId}'s task, or redefine it under another name.`,
        ),
      );
    }
  }
  if (resolution.unavailable.size === 0) {
    const valid = validEventNames(effectiveTooling, internalNames);
    const known = new Set(valid);
    for (const name of Object.keys(landofile.events ?? {})) {
      if (known.has(name) || pathIsBlocked(blocked, ["events", name])) continue;
      const suggestion = suggestionForUnknownKey(name, valid);
      issues.push(
        attributePlannerIssue(resolution.provenance, {
          rule: "landofile.event",
          path: ["events", name],
          message: `Unknown app event ${name}.`,
          suggestion: suggestion ?? `Use one of: ${valid.join(", ")}.`,
        }),
      );
    }
  }
  return issues;
};
