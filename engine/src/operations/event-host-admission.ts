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
import { reachedHostCode } from "@lando/landofile/host-code-text";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { AppPlan, LandofileEventName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { effectiveToolingForPlan, toolingSourceResolverForPlan } from "../planner/effective-tooling.ts";
import {
  eventStepSites,
  invocationAuthorityForPlan,
  shownSitesForPlan,
} from "../planner/invocation-authority.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import type { ReachedHostCode } from "../project-approval/events.ts";
import {
  type HostCodeGrant,
  eventGrant,
  stepOutsidePaths,
  toolingGrant,
} from "../project-approval/host-code.ts";
import { coveredEventFiles, findOutsideFiles, literalTargets } from "../project-approval/outside-files.ts";
import type { ResolvedToolingCommandStepLeaf, ResolvedToolingTaskStepLeaf } from "../tooling/step-runner.ts";
import { eventStepFile } from "./event-step-identity.ts";

export type ApproveHostEvent = (
  index: number,
  reached?: ReachedHostCode,
) => Effect.Effect<void, HostApprovalRequiredError>;

const siteGrant = (
  plan: AppPlan,
  targets: EventHostTargets,
  program: InvocationProgram,
  site: EventHostSite,
): HostCodeGrant | undefined => {
  const { tasks, outsideFiles } = targets;
  const shown = shownSitesForPlan(plan);
  if (site.kind === "event") {
    const own = eventStepSites(plan, site.event, site.index);
    return eventGrant(
      { ...site, ...own },
      {
        file: eventStepFile("project", plan.metadata.source),
        path: ["events", site.event, site.index],
      },
      literalTargets(site.step, outsideFiles),
      {
        runs: reachedHostCode(site.step, targets, shown, own.sites),
        outside: stepOutsidePaths(site.step, outsideFiles),
      },
    );
  }
  const task = site.kind === "task" ? tasks[site.name] : undefined;
  if (site.kind !== "task" || task === undefined) return undefined;
  const source = toolingSourceResolverForPlan(plan)(site.name);
  return toolingGrant(
    {
      name: site.name,
      task,
      sites: sitesUnder(program, ["tooling", site.name]),
      shownSites: sitesUnder(shown, ["tooling", site.name]),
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
  const tasks = effectiveToolingForPlan(plan) ?? {};
  const events = Object.fromEntries(
    Object.entries(plan.events ?? {}).map(([name, steps]) => [
      name,
      steps.flatMap(({ source, sourceIndex: index, step }) =>
        source === "project" ? [{ index, step }] : [],
      ),
    ]),
  );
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
  const program = invocationAuthorityForPlan(plan)?.sites ?? [];
  const targets: EventHostTargets = {
    tasks,
    events,
    sites: program,
    outsideFiles,
    isScript: (id) => scripts.has(id),
    // Without the plugin list, a command nobody else claims may be one of theirs.
    isPluginCommand: (id) => pluginCommands?.has(id) ?? true,
  };
  const sites = eventStepHostSites(step, targets);
  const own = eventStepSites(plan, event, leaf.authoredIndex).sites;
  const authored = events[event]?.find(({ index }) => index === leaf.authoredIndex)?.step;
  // The approval covers every round of a loop, so show them all when the text says what they are.
  const whole =
    authored !== undefined &&
    eventStepHostSites(authored, targets, own).every(({ reach, kind }) => kind !== "step" || reach === "host")
      ? authored
      : step;
  const files = yield* coveredEventFiles({
    appRoot: String(plan.root),
    writable: Object.values(plan.services).flatMap(({ mounts }) =>
      mounts.flatMap((mount) => (mount.type === "bind" && !mount.readOnly ? [mount.source] : [])),
    ),
    authored,
    step,
    outsideFiles,
  });
  const taken = eventHostPaths(step);
  const given = files.filter(({ named }) => taken.some(({ field }) => field[1] === named.field[1]));
  const folders = given.flatMap(({ named, outside }) =>
    named.kind === "folder" && outside.kind !== "unreadable" ? [[named.field[1], outside.target]] : [],
  );
  const approvedRun = run(
    folders.length === 0 ? leaf : { ...leaf, flags: { ...leaf.flags, ...Object.fromEntries(folders) } },
  );
  const file = given.find(({ named }) => named.kind === "file")?.outside;
  const scopedRun = taken.some(({ kind }) => kind === "file")
    ? approvedRun.pipe(
        Effect.provideService(HostFileScope, {
          root: String(plan.root),
          ...(file?.kind === "file" ? { approved: file.target } : {}),
        }),
      )
    : approvedRun;
  if (sites.length === 0) return yield* scopedRun;
  const grants = new Map(
    sites.flatMap((site) => {
      const grant = siteGrant(plan, targets, program, site);
      return grant === undefined ? [] : [[grant.scope, grant] as const];
    }),
  );
  const scriptIds = new Set(sites.flatMap((site) => (site.kind === "script" ? [site.id] : [])));
  yield* approve(leaf.authoredIndex, {
    files,
    runs: reachedHostCode(whole, targets, shownSitesForPlan(plan), whole === authored ? own : []),
    grants: [...grants.values()],
    scripts: [...scriptIds].flatMap((id) => scripts.get(id) ?? []),
  });
  return yield* scopedRun;
});
