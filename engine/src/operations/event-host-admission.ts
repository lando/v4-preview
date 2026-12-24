import { HostFileScope } from "@lando/data-mover/host-file";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { type InvocationProgram, sitesUnder } from "@lando/landofile/compiled-sites";
import {
  type EventHostSite,
  type EventHostTargets,
  eventHostPaths,
  eventStepHostSites,
  projectScriptId,
} from "@lando/landofile/host-code";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { AppPlan, LandofileEventName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { toolingSourceResolverForPlan } from "../planner/effective-tooling.ts";
import { hostChoiceError, planEventTargets, planHostChoices } from "../planner/event-host-choices.ts";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import type { ReachedHostCode } from "../project-approval/events.ts";
import { type HostCodeGrant, eventGrant, toolingGrant } from "../project-approval/host-code.ts";
import { coveredEventFiles, findOutsideFiles, literalTargets } from "../project-approval/outside-files.ts";
import type { ResolvedToolingCommandStepLeaf, ResolvedToolingTaskStepLeaf } from "../tooling/step-runner.ts";
import { eventStepFile } from "./event-step-identity.ts";

export type ApproveHostEvent = (
  index: number,
  reached?: ReachedHostCode,
) => Effect.Effect<void, HostApprovalRequiredError>;

const siteGrant = (
  plan: AppPlan,
  {
    tasks,
    outsideFiles,
    program,
  }: Pick<EventHostTargets, "tasks" | "outsideFiles"> & { readonly program: InvocationProgram },
  site: EventHostSite,
): HostCodeGrant | undefined => {
  if (site.kind === "event")
    return eventGrant(
      { ...site, sites: sitesUnder(program, ["events", site.event, site.index]) },
      {
        file: eventStepFile("project", plan.metadata.source),
        path: ["events", site.event, site.index],
      },
      literalTargets(site.step, outsideFiles),
    );
  const task = site.kind === "task" ? tasks[site.name] : undefined;
  if (site.kind !== "task" || task === undefined) return undefined;
  const source = toolingSourceResolverForPlan(plan)(site.name);
  return toolingGrant(
    {
      name: site.name,
      task,
      sites: sitesUnder(program, ["tooling", site.name]),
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
 *
 * Containers can change the project while a step runs, so a command that reads or writes a file gets the
 * scope it was approved for, and checks the file it opened or the folder it writes into against it. A
 * command that names an app folder gets the real place that was approved instead of the authored path.
 */
export const withHostStepApproval = Effect.fnUntraced(function* <
  Leaf extends ResolvedToolingTaskStepLeaf | ResolvedToolingCommandStepLeaf,
  A,
  E,
  R,
>(
  plan: AppPlan,
  event: LandofileEventName,
  leaf: Leaf,
  approve: ApproveHostEvent,
  run: (leaf: Leaf) => Effect.Effect<A, E, R>,
) {
  // `hostEvents` in config.yml belong to the installation, not the project.
  if (leaf.source === "host") return yield* run(leaf);
  const { tasks, events } = planEventTargets(plan);
  const scripts = new Map(
    (yield* bunShellScriptPaths(String(plan.root))).flatMap(({ absolutePath, relativePath }) => {
      const id = projectScriptId(absolutePath);
      return id === undefined ? [] : [[id, { file: absolutePath, relativePath }] as const];
    }),
  );
  const pluginCommands = yield* installedPluginCommands;
  const step =
    leaf.kind === "task"
      ? { task: leaf.task }
      : { command: leaf.command, flags: leaf.flags, args: leaf.args, raw: leaf.raw };
  const outsideFiles = yield* findOutsideFiles(String(plan.root), [
    step,
    ...Object.values(events).flatMap((steps) => steps.map((declared) => declared.step)),
  ]);
  const sites = eventStepHostSites(step, {
    tasks,
    events,
    outsideFiles,
    scriptIds: new Set(scripts.keys()),
    // Without the plugin list, a command nobody else claims may be one of theirs.
    isPluginCommand: (id) => pluginCommands?.has(id) ?? true,
  });
  // `app:trust` gives no approval for a hook that Lando refuses, so asking for one would never end.
  const refused = planHostChoices(plan).find(({ event, index }) =>
    sites.some((site) => site.kind === "event" && site.event === event && site.index === index),
  );
  if (refused !== undefined) return yield* hostChoiceError(refused);
  const files = yield* coveredEventFiles({
    appRoot: String(plan.root),
    writable: Object.values(plan.services).flatMap(({ mounts }) =>
      mounts.flatMap((mount) => (mount.type === "bind" && !mount.readOnly ? [mount.source] : [])),
    ),
    authored: events[event]?.find(({ index }) => index === leaf.authoredIndex)?.step,
    step,
    outsideFiles,
  });
  const folders = files.flatMap(({ named, outside }) =>
    named.kind === "folder" && outside.kind !== "unreadable" ? [[named.field[1], outside.target]] : [],
  );
  const approvedRun = run(
    folders.length === 0 ? leaf : { ...leaf, flags: { ...leaf.flags, ...Object.fromEntries(folders) } },
  );
  const file = files.find(({ named }) => named.kind === "file")?.outside;
  const scopedRun = eventHostPaths(step).some(({ kind }) => kind === "file")
    ? approvedRun.pipe(
        Effect.provideService(HostFileScope, {
          root: String(plan.root),
          ...(file?.kind === "file" ? { approved: file.target } : {}),
        }),
      )
    : approvedRun;
  if (sites.length === 0) return yield* scopedRun;
  const program = invocationAuthorityForPlan(plan)?.sites ?? [];
  const grants = new Map(
    sites.flatMap((site) => {
      const grant = siteGrant(plan, { tasks, outsideFiles, program }, site);
      return grant === undefined ? [] : [[grant.scope, grant] as const];
    }),
  );
  const scriptIds = new Set(sites.flatMap((site) => (site.kind === "script" ? [site.id] : [])));
  yield* approve(leaf.authoredIndex, {
    files,
    grants: [...grants.values()],
    scripts: [...scriptIds].flatMap((id) => scripts.get(id) ?? []),
  });
  return yield* scopedRun;
});
