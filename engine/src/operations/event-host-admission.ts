import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import {
  type EventHostSite,
  type EventHostTargets,
  eventStepHostSites,
  projectScriptId,
} from "@lando/landofile/host-code";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { AppPlan } from "@lando/sdk/schema";
import { Effect } from "effect";
import { effectiveToolingForPlan, toolingSourceResolverForPlan } from "../planner/effective-tooling.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import type { ReachedHostCode } from "../project-approval/events.ts";
import { type HostCodeGrant, eventGrant, toolingGrant } from "../project-approval/host-code.ts";
import type { ResolvedToolingCommandStepLeaf, ResolvedToolingTaskStepLeaf } from "../tooling/step-runner.ts";
import { eventStepFile } from "./event-step-identity.ts";

export type ApproveHostEvent = (
  index: number,
  reached?: ReachedHostCode,
) => Effect.Effect<void, HostApprovalRequiredError>;

const siteGrant = (
  plan: AppPlan,
  tasks: EventHostTargets["tasks"],
  site: EventHostSite,
): HostCodeGrant | undefined => {
  if (site.kind === "event")
    return eventGrant(site, {
      file: eventStepFile("project", plan.metadata.source),
      path: ["events", site.event, site.index],
    });
  const task = site.kind === "task" ? tasks[site.name] : undefined;
  if (site.kind !== "task" || task === undefined) return undefined;
  const source = toolingSourceResolverForPlan(plan)(site.name);
  return toolingGrant(
    {
      name: site.name,
      task,
      locate: (path) => {
        const origin = source.locate?.(path);
        return {
          file: origin !== undefined && "file" in origin ? (origin.file ?? source.path) : source.path,
          path: origin?.path ?? path,
        };
      },
    },
    false,
  );
};

/**
 * Approve a project `task:` or `command:` step, and everything it reaches on the host, before any of it
 * runs. Approving a task is not enough: that covers running it by hand, not on every event.
 */
export const withHostStepApproval = Effect.fnUntraced(function* <A, E, R>(
  plan: AppPlan,
  leaf: ResolvedToolingTaskStepLeaf | ResolvedToolingCommandStepLeaf,
  approve: ApproveHostEvent,
  run: Effect.Effect<A, E, R>,
) {
  // `hostEvents` in config.yml belong to the installation, not the project.
  if (leaf.source === "host") return yield* run;
  const tasks = effectiveToolingForPlan(plan) ?? {};
  const scripts = new Map(
    (yield* bunShellScriptPaths(String(plan.root))).flatMap(({ absolutePath, relativePath }) => {
      const id = projectScriptId(absolutePath);
      return id === undefined ? [] : [[id, { file: absolutePath, relativePath }] as const];
    }),
  );
  const pluginCommands = yield* installedPluginCommands;
  const sites = eventStepHostSites(
    leaf.kind === "task"
      ? { task: leaf.task }
      : { command: leaf.command, flags: leaf.flags, args: leaf.args, raw: leaf.raw },
    {
      tasks,
      events: Object.fromEntries(
        Object.entries(plan.events ?? {}).map(([event, steps]) => [
          event,
          steps.flatMap(({ source, sourceIndex: index, step }) =>
            source === "project" ? [{ index, step }] : [],
          ),
        ]),
      ),
      scriptIds: new Set(scripts.keys()),
      // Without the plugin list, a command nobody else claims may be one of theirs.
      isPluginCommand: (id) => pluginCommands?.has(id) ?? true,
    },
  );
  if (sites.length === 0) return yield* run;
  const grants = new Map(
    sites.flatMap((site) => {
      const grant = siteGrant(plan, tasks, site);
      return grant === undefined ? [] : [[grant.scope, grant] as const];
    }),
  );
  const scriptIds = new Set(sites.flatMap((site) => (site.kind === "script" ? [site.id] : [])));
  yield* approve(leaf.authoredIndex, {
    grants: [...grants.values()],
    scripts: [...scriptIds].flatMap((id) => scripts.get(id) ?? []),
  });
  return yield* run;
});
