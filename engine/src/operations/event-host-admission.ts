import { HostFileScope } from "@lando/data-mover/host-file";
import { type EventHostSite, eventHostPaths, eventStepHostSites } from "@lando/landofile/host-code";
import type { AppPlan, LandofileEventName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { requireApprovals } from "../project-approval/authorize.ts";
import { projectRequest } from "../project-approval/host-code.ts";
import { coveredEventFiles } from "../project-approval/outside-files.ts";
import { planHostCode } from "../project-approval/plan-exposure.ts";
import type { ResolvedToolingCommandStepLeaf, ResolvedToolingTaskStepLeaf } from "../tooling/step-runner.ts";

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
>(plan: AppPlan, event: LandofileEventName, leaf: Leaf, run: (leaf: Leaf) => Effect.Effect<A, E, R>) {
  // `hostEvents` in config.yml belong to the installation, not the project.
  if (leaf.source === "host") return yield* run(leaf);
  const step =
    leaf.kind === "task"
      ? { task: leaf.task }
      : { command: leaf.command, flags: leaf.flags, args: leaf.args, raw: leaf.raw };
  const code = yield* planHostCode(plan, step);
  const { outsideFiles } = code.targets;
  const authored = code.authored(event, leaf.authoredIndex);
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
  const sites = eventStepHostSites(step, code.targets);
  if (sites.length > 0) yield* requireStep(code, plan, event, leaf.authoredIndex, sites);
  return yield* scopedRun;
});

const requireStep = Effect.fnUntraced(function* (
  { stepGrant }: Effect.Success<ReturnType<typeof planHostCode>>,
  plan: AppPlan,
  event: LandofileEventName,
  index: number,
  sites: readonly EventHostSite[],
) {
  const grant = yield* stepGrant(event, index, sites);
  yield* requireApprovals(yield* projectRequest(String(plan.root), [grant]), "check");
});

/** Approve a project step whose own command runs on the host, whatever planning made of it. */
export const requireHostCommandStep = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: LandofileEventName,
  index: number,
) {
  yield* requireStep(yield* planHostCode(plan), plan, event, index, [{ kind: "step", reach: "host" }]);
});
