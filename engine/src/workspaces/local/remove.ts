import { rmdir } from "node:fs/promises";
import {
  discardUnfinishedWorkspace,
  hiddenWorkspaceFolders,
  removeWorkspaceRepository,
} from "@lando/git/workspace-repository";
import type { GitWorktreePin } from "@lando/git/worktree-pin";
import { shellArg } from "@lando/paths/shell-quote";
import type { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Ref } from "effect";
import { withAppMutationLock } from "../../operations/app-mutation-lock.ts";
import { destroyWorkspaceAppAtRoot } from "../../operations/destroy.ts";
import type { HostInventory } from "../../operations/host-inventory.ts";
import { exactUserPlan } from "../../operations/worktree-observation.ts";
import type {
  CompletedStep,
  RemovalGuard,
  StepCommand,
  StepEvidence,
  WorkspaceLifecycleCapability,
} from "../capabilities.ts";
import { workspacesFolder } from "../folder.ts";
import type { TargetWorkspace } from "../state.ts";
import { type WorkspaceInventory, holderProviders, silentProviders, workspaceRuntime } from "./observe.ts";
import {
  type Removal,
  bringHome,
  changed,
  inspectRemoval,
  locateRemoval,
  readLostCommits,
  refuse,
  removalRoot,
  unkeptCommits,
  withRemovalTask,
} from "./removal-folder.ts";
import { destroyInside, listed } from "./removal-judgement.ts";
import { workspaceDrained } from "./stop.ts";

/** Everything a provider still has for an app root. Copies that file sync keeps name no app folder. */
export const workspaceResources = (inventory: HostInventory, root: string) => ({
  containers: inventory.snapshots.flatMap(({ services }) =>
    services.flatMap(({ appRoot, app, service }) =>
      appRoot === root && app !== "global" ? [String(service)] : [],
    ),
  ),
  volumes: inventory.snapshots.flatMap(({ volumes }) =>
    volumes.flatMap(({ identity }) => (identity?.ownerRoot === root ? [identity.nativeName] : [])),
  ),
  recorded: inventory.appliedPlans.some((plan) => exactUserPlan(plan, root)),
});

/** A runtime that is not running lists no volumes, and a removal starts it to delete the app's. */
export const hasUnlistedVolumes = Effect.fnUntraced(function* (
  { checkout }: TargetWorkspace,
  inventory: WorkspaceInventory,
  root: string,
) {
  if (checkout === undefined) return false;
  const holders = holderProviders(inventory, root);
  const recorded = yield* inventory.recordedAt(root);
  return inventory.idleProviderIds.some((id) => holders.has(id) || recorded.has(id));
});

/** Refuses while a provider that may hold something of the app is silent: the removal could not delete it. */
export const requireKnownRuntime = Effect.fnUntraced(function* (
  removal: Removal,
  { name }: TargetWorkspace,
  inventory: WorkspaceInventory,
  root: string,
) {
  const runtime = yield* workspaceRuntime(inventory, root);
  const silent = yield* silentProviders(inventory, root);
  if (runtime !== "unknown" && silent.length === 0) return runtime;
  const from = silent.length === 0 ? "a provider" : `provider ${silent.join(", ")}`;
  return yield* refuse(removal, {
    reason: "not-stopped",
    message: `Lando could not check whether workspace ${name} is stopped, because it got no complete answer from ${from}.`,
    items: [],
    commands: ["lando doctor"],
  });
});

const refuseResources = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  { root, folder }: Pick<Effect.Success<ReturnType<typeof locateRemoval>>, "root" | "folder">,
) {
  const { name, repository } = workspace;
  const inventory = yield* removal.inventory;
  yield* requireKnownRuntime(removal, workspace, inventory, root);
  const { containers, volumes, recorded } = workspaceResources(inventory, root);
  if (containers.length === 0 && volumes.length === 0 && !recorded) return;
  const items = [
    ...containers.map((service) => `service ${service}`),
    ...volumes.map((volume) => `volume ${volume}`),
  ];
  const inside = destroyInside(root, repository.root);
  const gone = folder.state === "absent";
  return yield* refuse(removal, {
    reason: "recreated",
    message: `The app of workspace ${name} still has containers or volumes, or was started again${items.length === 0 ? "" : `: ${listed(items)}`}.${gone ? "" : ` ${inside.advice}`}`,
    items,
    commands: gone ? [`lando destroy --root ${shellArg(root)} --yes`] : inside.commands,
  });
});

/** A "yes" covers only the commits that the question counted. */
const requireCountedCommits = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  pin: GitWorktreePin,
) {
  const { reflogCommits } = yield* Ref.get(removal.approved);
  const lost = yield* readLostCommits(removal, workspace, pin);
  if (lost.some((commit) => !reflogCommits.includes(commit))) return yield* changed(removal, workspace);
});

/** Whatever the first guard passed and the second one does not is a change made in between. */
const isChange = (error: { readonly _tag: string; readonly reason?: unknown }) =>
  error._tag === "WorkspaceRemoveRefusedError" ||
  (error._tag === "GitRepositoryError" && error.reason === "unstable");

export const guardRemoval = Effect.fnUntraced(function* (
  removal: Removal,
  { workspace, confirmedIgnored, checkpoint }: Parameters<WorkspaceLifecycleCapability["guardRemoval"]>[0],
) {
  if (checkpoint?.pending !== undefined) yield* Ref.set(removal.progress, "deleting");
  const place = yield* locateRemoval(removal, workspace);
  if (checkpoint?.completed.includes("destroy")) yield* refuseResources(removal, workspace, place);
  if (place.folder.state !== "created") return { _tag: "Absent" } satisfies RemovalGuard;
  const { pin } = place.folder;
  const confirmed = confirmedIgnored ?? [];
  const inspection = yield* bringHome(
    removal,
    workspace,
    pin,
    yield* inspectRemoval(removal, workspace, pin, confirmed),
    confirmed,
  );
  yield* Ref.set(removal.named, inspection.commits);
  yield* requireCountedCommits(removal, workspace, pin);
  return { _tag: "Inspected", inspectionDigest: inspection.identity } satisfies RemovalGuard;
});

/** Runs the guard again without bringing anything home, and refuses what differs from the first time. */
const repeatGuard = Effect.fnUntraced(
  function* (
    removal: Removal,
    { workspace, confirmedIgnored, removal: guard }: StepCommand<"destroy" | "prune">,
  ) {
    const place = yield* locateRemoval(removal, workspace);
    const { folder } = place;
    if (guard === undefined || (guard._tag === "Inspected") !== (folder.state === "created"))
      return yield* changed(removal, workspace);
    if (guard._tag === "Inspected" && folder.state === "created") {
      const inspection = yield* inspectRemoval(removal, workspace, folder.pin, confirmedIgnored ?? []);
      if (
        inspection.identity !== guard.inspectionDigest ||
        (yield* unkeptCommits(removal, workspace, inspection)).size > 0
      )
        return yield* changed(removal, workspace);
      yield* requireCountedCommits(removal, workspace, folder.pin);
    }
    return place;
  },
  (effect, removal, { workspace }) =>
    effect.pipe(Effect.catchIf(isChange, () => changed(removal, workspace))),
);

const locked = <A, E, R>(root: AbsolutePath, work: Effect.Effect<A, E, R>) =>
  withAppMutationLock({ kind: "user", id: root, root }, work);

export const performDestroy = Effect.fnUntraced(function* (
  removal: Removal,
  command: StepCommand<"destroy">,
) {
  const { workspace } = command;
  const root = yield* removalRoot(workspace);
  yield* locked(
    root,
    Effect.gen(function* () {
      yield* Ref.update(removal.progress, (progress) => (progress === "new" ? "checking" : progress));
      const place = yield* repeatGuard(removal, command);
      const inventory = yield* removal.inventory;
      const runtime = yield* requireKnownRuntime(removal, workspace, inventory, root);
      const { volumes } = workspaceResources(inventory, root);
      const unlisted = yield* hasUnlistedVolumes(workspace, inventory, root);
      const approved = yield* Ref.get(removal.approved);
      if (
        !approved.volumesUnlisted &&
        (unlisted || volumes.some((volume) => !approved.volumes.includes(volume)))
      )
        return yield* changed(removal, workspace);
      if ((runtime !== "stopped" && runtime !== "absent") || !(yield* workspaceDrained(root)))
        return yield* changed(removal, workspace);
      yield* Ref.set(removal.progress, "deleting");
      // Without a recorded checkout Lando never started an app here, and the folder is someone else's.
      if (workspace.checkout === undefined && place.folder.state === "foreign") return;
      const { dataVolumesRemoved, cacheVolumesRemoved } = yield* destroyWorkspaceAppAtRoot(root);
      yield* refuseResources(removal, workspace, place);
      yield* Ref.set(
        removal.deletedVolumes,
        unlisted && volumes.length === 0 && (dataVolumesRemoved || cacheVolumesRemoved)
          ? "unlisted"
          : volumes,
      );
    }),
  );
  return { step: "destroy" } satisfies CompletedStep;
});

/** Other workspaces, or what the person saved from this one, keep the folder. */
const removeEmptyParent = ({ repository }: TargetWorkspace) =>
  Effect.promise(() => rmdir(workspacesFolder(repository.root)).catch(() => undefined));

export const performPrune = Effect.fnUntraced(function* (removal: Removal, command: StepCommand<"prune">) {
  const { workspace } = command;
  const root = yield* removalRoot(workspace);
  yield* locked(
    root,
    Effect.gen(function* () {
      const place = yield* locateRemoval(removal, workspace);
      yield* refuseResources(removal, workspace, place);
      const pin = place.folder.state === "created" ? place.folder.pin : workspace.checkout;
      const token = workspace.id;
      const deleted =
        pin === undefined
          ? discardUnfinishedWorkspace({ path: root, token })
          : removeWorkspaceRepository({ pin, token, check: repeatGuard(removal, command) }).pipe(
              Effect.catchIf(isChange, () => changed(removal, workspace)),
            );
      yield* place.folder.state === "created"
        ? withRemovalTask(
            workspace,
            { id: "folder", tree: "Delete the folder of", label: "Delete folder" },
            deleted,
          )
        : deleted;
      yield* removeEmptyParent(workspace);
    }),
  );
  return { step: "prune" } satisfies CompletedStep;
});

/** A resume always runs the teardown again, so that routes are withdrawn whatever the first try reached. */
export const destroyEvidence = Effect.fnUntraced(function* (
  { progress }: Removal,
  { workspace }: StepCommand<"destroy">,
) {
  const root = yield* removalRoot(workspace);
  return yield* locked(
    root,
    Effect.map(
      Ref.get(progress),
      (reached): StepEvidence =>
        reached === "checking" ? { outcome: "not-applied" } : { outcome: "incomplete", step: "destroy" },
    ),
  );
});

export const pruneEvidence = Effect.fnUntraced(function* (
  removal: Removal,
  { workspace }: StepCommand<"prune">,
) {
  const root = yield* removalRoot(workspace);
  return yield* locked(
    root,
    Effect.gen(function* () {
      const { folder } = yield* locateRemoval(removal, workspace);
      const hidden = yield* hiddenWorkspaceFolders({ path: root, token: workspace.id });
      const complete = folder.state !== "created" && !hidden.removal && !hidden.disposable;
      if (complete) yield* removeEmptyParent(workspace);
      return (
        complete
          ? { outcome: "complete", completed: { step: "prune" } }
          : { outcome: "incomplete", step: "prune" }
      ) satisfies StepEvidence;
    }),
  );
});
