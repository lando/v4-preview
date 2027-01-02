import { join } from "node:path";
import { hasCompleteCommit, resolveGitCommit } from "@lando/git/commits";
import { GitRepositoryError } from "@lando/git/repository-error";
import { keptWorkspaceRefs, projectNames } from "@lando/git/workspace-fetch";
import { leavesLfsContent } from "@lando/git/workspace-removal";
import { isPathWithin } from "@lando/paths";
import { shellArg } from "@lando/paths/shell-quote";
import { causeRemediation, failureOutcomeFromCause, mapFailureCause } from "@lando/sdk/command-result";
import {
  WorkspaceAdmissionError,
  WorkspaceRemoveRefusedError,
  WorkspaceRequestError,
  WorkspaceSourceError,
  causeMessage,
} from "@lando/sdk/errors";
import type { AbsolutePath, WorkspaceRemoveResult } from "@lando/sdk/schema";
import { type Cause, Effect, Ref, type Scope } from "effect";
import { previewSnapshotCatalogs } from "../../operations/destroy-snapshots.ts";
import { ProjectApprovalPrompt } from "../../project-approval/authorize.ts";
import { publishCommandWarnings } from "../../services/command-warnings.ts";
import { makeEngineGitHost } from "../../services/git-host.ts";
import { workspaceClient } from "../client.ts";
import type { ClientMutation } from "../client-request.ts";
import type { ClientWorkspace } from "../client-state.ts";
import { workspaceRef } from "../folder.ts";
import { intentDigest } from "../intent.ts";
import { primaryWorkspaceFailure } from "../owner-failure.ts";
import { activeRemovalId } from "../selectors.ts";
import { type TargetWorkspace, openWorkspaceTarget } from "../state.ts";
import { makeWorkspaceTarget } from "../target.ts";
import type { WorkspaceFetchDetails } from "./fetch.ts";
import {
  type WorkspacePowerOptions,
  attachFailureDirectory,
  makeLocalWorkspaceCapabilities,
} from "./lifecycle.ts";
import type { WorkspaceInventory } from "./observe.ts";
import type { ProjectLocation } from "./project.ts";
import {
  type Removal,
  inspectRemoval,
  locateRemoval,
  makeRemoval,
  moveAway,
  readLostCommits,
  refuse,
  refuseUndeletable,
  withRemovalTask,
} from "./removal-folder.ts";
import { destroyInside, ignoredEntries, judgeIgnored } from "./removal-judgement.ts";
import { hasUnlistedVolumes, requireKnownRuntime, workspaceResources } from "./remove.ts";
import { startIsUnfinished, workspaceDrained } from "./stop.ts";

export type RemoveWorkspaceOptions = WorkspacePowerOptions & {
  /** The flags of this command that a printed command must repeat. */
  readonly flags: readonly ("--include-ignored" | "--yes")[];
};

/** Everything the question has to name. */
export type RemovalPreview = {
  readonly name: string;
  readonly folder: AbsolutePath;
  readonly folderState: "created" | "absent" | "foreign";
  readonly running: boolean;
  readonly volumes: readonly string[];
  /** A runtime that is not running cannot list its volumes, and a removal starts it to delete them. */
  readonly volumesUnlisted: boolean;
  /** Ignored entries, and Git repositories inside them. A "yes" covers only what the person was shown. */
  readonly entries: readonly string[];
  readonly repositories: readonly string[];
  readonly reflogCommits: readonly string[];
  /** Commits come home without the Git LFS content they name. */
  readonly leavesLfsContent: boolean;
  /** The last commit Lando knows of a folder that it cannot check any more. */
  readonly lastCommit?: { readonly commit: string; readonly inProject: boolean };
};

/** What only the human result shows. */
export type RemovedWorkspaceDetails = Partial<Pick<WorkspaceFetchDetails, "takenNames" | "branch">> & {
  readonly name: string;
  readonly folder?: string;
  readonly folderState?: RemovalPreview["folderState"];
  readonly volumesUnlisted?: boolean;
  readonly refCommit?: string;
};

const previewRemoval = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  { info, lastFetchedCommit }: ClientWorkspace,
) {
  const { host } = removal;
  const { name, repository } = workspace;
  const { root, folder } = yield* locateRemoval(removal, workspace);
  if (folder.state === "created") yield* refuseUndeletable(removal, workspace, root);
  const inventory = yield* removal.inventory;
  const runtime = yield* requireKnownRuntime(removal, workspace, inventory, root);
  if (folder.state === "created" && (yield* startIsUnfinished(root)) !== undefined) {
    const { advice, commands } = destroyInside(root, repository.root, " --keep-data");
    return yield* refuse(removal, {
      reason: "not-stopped",
      message: `An interrupted start of workspace ${name} left file sync unfinished. Finish the start with lando workspace:start ${name}, or stop its app and keep its volumes. ${advice}`,
      items: [],
      commands,
    });
  }

  const { containers, volumes, recorded } = workspaceResources(inventory, root);
  const volumesUnlisted = yield* hasUnlistedVolumes(workspace, inventory, root);
  const hasApp = containers.length > 0 || volumes.length > 0 || volumesUnlisted || recorded;
  const base = {
    volumesUnlisted,
    name,
    folder: root,
    folderState: folder.state,
    running: runtime === "running",
    volumes,
  };
  if (folder.state !== "created") {
    const commit = info.headCommit ?? lastFetchedCommit ?? info.commit;
    const inProject = yield* hasCompleteCommit(host, repository, commit).pipe(
      Effect.orElseSucceed(() => false),
    );
    return {
      hasApp,
      preview: {
        ...base,
        entries: [],
        repositories: [],
        reflogCommits: [],
        leavesLfsContent: false,
        lastCommit: { commit, inProject },
      } satisfies RemovalPreview,
    };
  }

  const { pin } = folder;
  const inspect = inspectRemoval(removal, workspace, pin);
  const inspection = yield* runtime === "running"
    ? inspect.pipe(
        // An app that writes files makes one reading fail now and then.
        Effect.catchIf(isUnstable, () => inspect),
        Effect.catchIf(isUnstable, () =>
          refuse(removal, {
            reason: "not-stopped",
            message: `Files in workspace ${name} changed while Lando was checking them.`,
            items: [],
            commands: [`lando workspace:stop ${name}`],
          }),
        ),
      )
    : inspect;
  const reflogCommits = yield* readLostCommits(removal, workspace, pin).pipe(
    Effect.catchIf(
      (error) =>
        error.reason === "git-redirected" &&
        error.paths?.includes(join(repository.root, ".git")) === true &&
        !isPathWithin(root, repository.root),
      Effect.fnUntraced(function* () {
        const stop = runtime === "running" || !(yield* workspaceDrained(root));
        const advice = stop
          ? "Stop the app before moving the folder."
          : "Move the workspace folder aside to keep its files and commits, then remove the rest.";
        return yield* refuse(removal, {
          reason: stop ? "not-stopped" : "replaced",
          message: `Lando cannot save the commits of workspace ${name} because the original project repository is missing or replaced. ${advice}`,
          items: [],
          commands: stop ? [`lando workspace:stop ${name}`] : yield* moveAway(root),
        });
      }),
    ),
  );
  return {
    hasApp,
    preview: {
      ...base,
      ...ignoredEntries(inspection),
      reflogCommits,
      leavesLfsContent: yield* leavesLfsContent(host, {
        workspace: pin,
        project: repository,
        base: workspace.commit,
      }),
    } satisfies RemovalPreview,
  };
});

const isUnstable = (error: { readonly _tag: string; readonly reason?: unknown }) =>
  error._tag === "GitRepositoryError" && error.reason === "unstable";

/** Another command holds the workspace. Its status says which one. */
const lookFirst = (name: string, error: WorkspaceAdmissionError) =>
  new WorkspaceAdmissionError({
    ...error,
    message: error.message,
    remediation: `lando workspace:status ${name}`,
  });

type RemovalFailure = WorkspaceAdmissionError | WorkspaceRemoveRefusedError | GitRepositoryError;

/** Puts back the text and the commands of a refusal, and says how to go on after them. */
const explainRefusal = Effect.fnUntraced(function* <E extends { readonly _tag: string }>(
  { refused }: Removal,
  name: string,
  flags: RemoveWorkspaceOptions["flags"],
  progress: { readonly unfinished: boolean; readonly stopped: boolean },
  cause: Cause.Cause<E>,
) {
  const held = yield* Ref.get(refused);
  const { workspaceReceipt } = failureOutcomeFromCause(cause);
  const unfinished = progress.unfinished || workspaceReceipt?.delivery === "unfinished";
  return yield* Effect.failCause(
    mapFailureCause(cause, (error, role): E | RemovalFailure => {
      if (error instanceof WorkspaceAdmissionError) return lookFirst(name, error);
      if (held === undefined || role !== undefined || error._tag !== held.error._tag) return error;
      const again = [
        "lando workspace:remove",
        name,
        ...new Set([...flags, ...(held.error.reason === "ignored" ? ["--include-ignored"] : [])]),
      ].join(" ");
      const props = {
        message: [
          held.error.message,
          ...(unfinished ? [] : ["Nothing was removed."]),
          ...(progress.stopped
            ? [`Its app is stopped now. Start it again: lando workspace:start ${name}.`]
            : []),
        ].join(" "),
        remediation: [...held.commands, again].join("\n"),
        ...(workspaceReceipt === undefined ? {} : { context: { receipt: workspaceReceipt } }),
      };
      return held.error._tag === "GitRepositoryError"
        ? new GitRepositoryError({ ...held.error, ...props })
        : new WorkspaceRemoveRefusedError({
            ...props,
            reason: held.error.reason,
            ...(held.error.items === undefined ? {} : { items: held.error.items }),
          });
    }),
  );
});

const insideFolder = ({ projectRoot }: ProjectLocation, name: string, flags: readonly string[]) =>
  new WorkspaceSourceError({
    reason: "not-main-worktree",
    message: "You are inside the folder this would delete.",
    remediation: `cd ${shellArg(projectRoot)}\n${["lando workspace:remove", name, ...flags].join(" ")}`,
  });

const invalidState = (message: string, remediation: string) =>
  new WorkspaceRequestError({ reason: "invalid-state", message, remediation });

/**
 * Removes a local workspace in any state. `confirm` is asked once, before anything is stopped or stored,
 * and answers with the ignored entries that may be deleted.
 */
export const removeWorkspace = <E, R>(
  location: ProjectLocation,
  options: RemoveWorkspaceOptions,
  inventory: Effect.Effect<WorkspaceInventory, never, Scope.Scope>,
  confirm: (preview: RemovalPreview) => Effect.Effect<readonly string[], E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectRoot } = location;
      const { flags } = options;
      const host = yield* makeEngineGitHost();
      const removal = yield* makeRemoval(host, inventory);
      const capabilities = yield* makeLocalWorkspaceCapabilities({ host, inventory, removal }).pipe(
        Effect.provideService(ProjectApprovalPrompt, { allowed: false }),
      );
      const target = yield* makeWorkspaceTarget(capabilities);
      const client = yield* workspaceClient(projectRoot);
      const origin = { origin: "native", surface: "cli", repositoryRoot: projectRoot } as const;
      const send = (mutation: ClientMutation, confirmedIgnored?: readonly string[]) =>
        client
          .mutate(mutation, (intent, _binding, { resume }) =>
            target.mutate({
              origin,
              intent,
              digest: intentDigest(intent),
              resume,
              ...(confirmedIgnored === undefined ? {} : { confirmedIgnored }),
            }),
          )
          .pipe(Effect.catchCause(attachFailureDirectory));

      /** Repeats the answer to a request that has ended, or says why this one cannot be sent. */
      const replay = Effect.fnUntraced(function* (id: string) {
        const receipt = yield* send({
          method: "remove",
          requestId: id,
          ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
        });
        const result: WorkspaceRemoveResult = {
          workspaceId: receipt.workspaceId,
          kept: [],
          removed: [],
          receipt,
        };
        const details: RemovedWorkspaceDetails = {
          name: (yield* client.request(id))?.intent.name ?? receipt.workspaceId,
        };
        return { result, details };
      });
      let selector: string;
      if (options.requestId === undefined) selector = options.workspace;
      else {
        const request = yield* client.request(options.requestId);
        const intent = request?.intent;
        if (
          intent?.method !== "remove" ||
          request?.delivery === "settled" ||
          (options.workspace !== undefined && ![intent.workspaceId, intent.name].includes(options.workspace))
        )
          return yield* replay(options.requestId);
        selector = intent.workspaceId;
      }

      const { workspaceId, name } = (yield* client.lookup(selector)).info;
      if (location.kind === "workspace" && location.row.id === workspaceId)
        return yield* insideFolder(location, name, flags);
      const targetState = yield* openWorkspaceTarget;
      // The client asks about its newest request. That can be one that had to wait for the removal, so ask
      // about the removal that the target itself names, unfinished or complete.
      const before = yield* targetState.get;
      const removalId =
        activeRemovalId(before, workspaceId) ??
        before?.tombstones.find(({ id }) => id === workspaceId)?.completingRequest;
      const known = removalId === undefined ? undefined : yield* client.request(removalId);
      // The target can know more than the client: a generation, or how an interrupted request ended.
      const { pending, workspace: observed } = yield* client.status(
        workspaceId,
        (query) => target.status({ origin, ...query }),
        options.requestId ?? known?.intent.requestId,
      );
      if (pending?.method === "remove" && pending.outcome === "success")
        return yield* replay(pending.requestId);
      const unfinished =
        pending?.method === "remove" && pending.delivery === "unfinished" ? pending.requestId : undefined;
      // A removal that died is `partial`, so another command is at work on this one.
      if (options.requestId === undefined && unfinished !== undefined && observed?.state === "removing")
        return yield* new WorkspaceAdmissionError({
          reason: "in-progress",
          message: `Another command is removing workspace ${name}.`,
          remediation: `lando workspace:status ${name}`,
        });
      // Only the request that began a removal can finish it.
      const requestId = options.requestId ?? unfinished;
      const recorded = yield* client.lookup(workspaceId);
      const state = yield* targetState.get;
      const workspace = state?.workspaces.find(({ id }) => id === workspaceId);
      if (recorded.info.generation === undefined || workspace === undefined)
        return yield* invalidState(
          `Workspace ${name} was never created, because its create request did not finish.`,
          pending === undefined
            ? `lando workspace:status ${name}`
            : `lando workspace:create --request ${pending.requestId}`,
        );

      const explained = <A, Failure extends { readonly _tag: string }, Services>(
        work: Effect.Effect<A, Failure, Services>,
        progress: Parameters<typeof explainRefusal>[3],
      ) => Effect.catchCause(work, (cause) => explainRefusal(removal, name, flags, progress, cause));
      const { preview, hasApp } = yield* explained(previewRemoval(removal, workspace, recorded), {
        unfinished: requestId !== undefined,
        stopped: false,
      });
      const root = preview.folder;
      const snapshots = yield* previewSnapshotCatalogs([root], false).pipe(
        Effect.orElseSucceed(() => ({ snapshots: "unknown", checkpoints: "unknown" }) as const),
      );
      const confirmed = hasApp || preview.folderState === "created" ? yield* confirm(preview) : [];
      const unconfirmed = judgeIgnored(name, preview, confirmed);
      if (unconfirmed !== undefined)
        return yield* explained(refuse(removal, unconfirmed), {
          unfinished: requestId !== undefined,
          stopped: false,
        });
      yield* Ref.set(removal.approved, preview);

      const mustStop =
        requestId === undefined && (workspace.held || preview.running || !(yield* workspaceDrained(root)));
      if (mustStop)
        yield* withRemovalTask(
          workspace,
          { id: "stop", tree: "Stop", label: "Stop app" },
          send({ method: "stop", workspace: workspaceId }),
        ).pipe(
          Effect.catchCause((cause) => {
            const error = primaryWorkspaceFailure(cause);
            const receipt = failureOutcomeFromCause(cause).workspaceReceipt;
            if (error instanceof WorkspaceAdmissionError) return Effect.fail(lookFirst(name, error));
            if (error === undefined || passedOn.has(error._tag)) return Effect.failCause(cause);
            return Effect.fail(
              new WorkspaceRemoveRefusedError({
                reason: "not-stopped",
                message: `Lando could not stop workspace ${name}, so nothing was removed. ${[causeMessage(error), causeRemediation(error)].join(" ")}`,
                remediation: `lando workspace:status ${name}`,
                ...(receipt === undefined ? {} : { context: { receipt } }),
              }),
            );
          }),
        );

      const { workspace: _gone, ...receipt } = yield* explained(
        send(
          requestId === undefined
            ? { method: "remove", workspace: workspaceId }
            : { method: "remove", requestId },
          confirmed,
        ),
        { unfinished: false, stopped: mustStop },
      );

      if (preview.folderState === "foreign")
        yield* publishCommandWarnings([
          {
            code: "LANDO_WORKSPACE_FOLDER_KEPT",
            message: `The folder at ${root} is not the one Lando created for workspace ${name}, so it was left alone.`,
            remediation: "Delete it yourself if you do not need it.",
            context: { workspace: name },
          },
        ]);
      const ref = workspaceRef(name, workspaceId);
      const refCommit = yield* resolveGitCommit(host, workspace.repository, ref).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      // The workspace is gone by now, so nothing below may turn that into a failure.
      const keptRefs = yield* keptWorkspaceRefs(host, workspace.repository, ref).pipe(
        Effect.orElseSucceed(() => []),
      );
      const named = (yield* Ref.get(removal.named)).toSorted(
        (a, b) => Number(b.name.startsWith("refs/heads/")) - Number(a.name.startsWith("refs/heads/")),
      );
      const deletedVolumes = yield* Ref.get(removal.deletedVolumes);
      const result: WorkspaceRemoveResult = {
        workspaceId,
        ...(refCommit === undefined ? {} : { ref }),
        kept: keptRefs
          .filter(({ commit }) => commit !== refCommit)
          .map((item) => ({
            name: named.find(({ commit }) => commit === item.commit)?.name ?? item.commit.slice(0, 7),
            ...item,
          })),
        removed: [
          ...(preview.folderState === "created" ? [root] : []),
          ...(deletedVolumes === "unlisted"
            ? ["volumes that Lando could not name"]
            : deletedVolumes.map((volume) => `volume ${volume}`)),
        ],
        ...(snapshots.snapshots === 0 && snapshots.checkpoints === 0 ? {} : { snapshots }),
        receipt,
      };
      const details: RemovedWorkspaceDetails = {
        name,
        folder: root,
        folderState: preview.folderState,
        volumesUnlisted: preview.volumesUnlisted,
        ...(refCommit === undefined
          ? {}
          : {
              refCommit,
              ...(yield* projectNames(host, workspace.repository, { name, commit: refCommit }).pipe(
                Effect.orElseSucceed(() => ({})),
              )),
            }),
      };
      return { result, details };
    }),
  );

/** Failures of a stop that say what to do themselves. */
const passedOn: ReadonlySet<string> = new Set(["StateStoreError", "WorkspaceRequestError"]);
