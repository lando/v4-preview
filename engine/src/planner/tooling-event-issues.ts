import { ConfigLintRule, suggestionForUnknownKey } from "@lando/sdk/schema";
import { unmovableAliasFindings } from "../commands/unmovable-aliases.ts";
import { builtInCommandFacts } from "../composition.ts";
import { isEphemeralStep } from "../operations/event-step-availability.ts";
import { reservedToolingNameConflict } from "../operations/reserved-aliases.ts";
import { reservedEventCollisions, validEventNames } from "./event-names.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import { type PlannerIssue, attributePlannerIssue } from "./resolved-validation.ts";
import { enabledToolingEntries } from "./tooling-composition.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/** `commandAliases` entries no alias setting moves, which the Landofile may not name even under `enabled: false`. */
const unmovableCommandAliasIssues = (resolution: ResolvedLandofile): ReadonlyArray<PlannerIssue> =>
  // Read the host's built-in aliases only for an entry that could name one: a planner without
  // installed composition still plans a Landofile that sets no `commandAliases`.
  unmovableAliasFindings(resolution.landofile.commandAliases, {
    get aliases() {
      return builtInCommandFacts().aliases;
    },
  }).map((finding) =>
    attributePlannerIssue(resolution.provenance, {
      rule: ConfigLintRule.LandofileTooling,
      reason: finding.rule,
      path: finding.path,
      message: finding.message,
      suggestion: finding.remediation,
    }),
  );

/** A one-off container copies a planned service, so it needs one, and post-destroy has removed it. */
const ephemeralStepIssues = (resolution: ResolvedLandofile): ReadonlyArray<PlannerIssue> =>
  Object.entries(resolution.landofile.events ?? {}).flatMap(([event, steps]) =>
    (steps ?? []).flatMap((step, index) => {
      const path = ["events", event, index];
      if (!isEphemeralStep(step) || pathIsBlocked(resolution.blocked, path)) return [];
      const host = typeof step !== "string" && "service" in step && step.service === ":host";
      if (!host && event !== "post-destroy") return [];
      return [
        attributePlannerIssue(resolution.provenance, {
          rule: ConfigLintRule.LandofileEvent,
          path: [...path, host ? "service" : "ephemeral"],
          message: host
            ? `events.${event}[${index}] sets ephemeral: true with service: ":host"; a one-off container copies a service.`
            : `events.${event}[${index}] sets ephemeral: true, but post-destroy runs after Lando removed the app's services and storage.`,
          suggestion: host
            ? "Remove ephemeral: true to run the step on the host, or name the service to copy."
            : 'Move the step to pre-destroy, or remove ephemeral: true and set service: ":host" to run it on the host.',
        }),
      ];
    }),
  );

export const toolingAndEventIssues = (resolution: ResolvedLandofile): ReadonlyArray<PlannerIssue> => {
  const { landofile } = resolution;
  const { blocked } = resolution;
  const { tasks: effectiveTooling, provenance, internalNames } = resolution.toolingResolution;
  const internal = new Set(internalNames);
  const issues: PlannerIssue[] = [
    ...unmovableCommandAliasIssues(resolution),
    ...ephemeralStepIssues(resolution),
  ];
  for (const [name] of enabledToolingEntries(effectiveTooling)) {
    if (internal.has(name) || pathIsBlocked(blocked, ["tooling", name])) continue;
    const serviceTypeId = provenance[name]?.serviceTypeId;
    const source = toolingIssueSource(provenance, name, []);
    const issue = (message: string, suggestion: string): PlannerIssue => ({
      rule: ConfigLintRule.LandofileTooling,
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
          rule: ConfigLintRule.LandofileEvent,
          path: ["events", name],
          message: `Unknown app event ${name}.`,
          suggestion: suggestion ?? `Use one of: ${valid.join(", ")}.`,
        }),
      );
    }
  }
  return issues;
};
