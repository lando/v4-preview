import { WorkspaceMachineError, WorkspaceRequestError } from "@lando/sdk/errors";
import type { WorkspaceStatus } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { WorkspaceMutationError, WorkspaceTargetError } from "./capabilities.ts";
import { type WorkspaceDispatch, dispatchRequest } from "./client-delivery.ts";
import { learnStatus } from "./client-observation.ts";
import { type ObservationTarget, statusFailureVerdict, wrongAnswer } from "./client-reply.ts";
import { type ClientMutation, findWorkspace, unknownWorkspace } from "./client-request.ts";
import {
  type ClientWorkspace,
  WorkspaceClientBinding,
  allowedRecovery,
  clientStore,
  latestPending,
  pending,
  recordFetch,
  recordedBinding,
  recordedList,
} from "./client-state.ts";
import { recoveryActions } from "./receipts.ts";

const inUse = () =>
  new WorkspaceMachineError({
    reason: "in-use",
    message: "Workspace records still refer to this machine.",
    remediation: "Retire the workspaces or use `lando workspace:machine:remove` to explicitly forget them.",
  });

/** Opening a client and reading the recorded view never enrolls a project or mints an installation. */
export const workspaceClient = Effect.fn("WorkspaceClient.open")(function* (repoRoot: string) {
  const store = yield* clientStore(repoRoot);

  const bind = Effect.fn("WorkspaceClient.bind")(function* (binding: WorkspaceClientBinding) {
    if (!Schema.is(WorkspaceClientBinding)(binding)) {
      return yield* new WorkspaceMachineError({
        reason: "not-bound",
        message: "An enrolled machine needs a verified identity and a non-reserved alias.",
        remediation: "Choose an alias other than local or auto and repeat enrollment.",
      });
    }
    yield* store.installation;
    return yield* store.edit((project) => {
      const current = project.bindings.find((b) => b.alias === binding.alias);
      const changed =
        current &&
        (current.installationId !== binding.installationId ||
          current.userDataRootIdentity !== binding.userDataRootIdentity);
      if (changed && project.workspaces.some((w) => w.machine.alias === binding.alias)) {
        return Effect.fail(inUse());
      }
      // Retained requests use their own offer. Never replay them on a replacement installation.
      const requests = changed
        ? project.requests.filter((r) => r.intent.machine.alias !== binding.alias)
        : project.requests;
      const bindings = [...project.bindings.filter((b) => b !== current), binding];
      return Effect.succeed({ project: { ...project, bindings, requests }, result: undefined });
    });
  });

  const unbind = (alias: string, forgetWorkspaces = false) =>
    store.edit((project) => {
      if (!project.bindings.some((b) => b.alias === alias)) {
        return Effect.fail(
          new WorkspaceMachineError({
            reason: "unknown-alias",
            message: "This project has no machine with that alias.",
            remediation: "Run `lando workspace:machine:list` to see the enrolled aliases.",
          }),
        );
      }
      const forgotten = project.workspaces
        .filter((w) => w.machine.alias === alias)
        .map((w) => w.info.workspaceId);
      if (forgotten.length && !forgetWorkspaces) return Effect.fail(inUse());
      return Effect.succeed({
        project: {
          ...project,
          bindings: project.bindings.filter((b) => b.alias !== alias),
          workspaces: project.workspaces.filter((w) => w.machine.alias !== alias),
          requests: project.requests.filter((r) => r.intent.machine.alias !== alias),
        },
        result: forgotten,
      });
    });

  const lookup = Effect.fn("WorkspaceClient.lookup")(function* (selector: string) {
    const workspace = findWorkspace(yield* store.read, selector);
    if (!workspace) return yield* unknownWorkspace();
    return workspace;
  });

  const status = Effect.fn("WorkspaceClient.status")(function* <R>(
    selector: string,
    read: (
      query: ObservationTarget,
      binding: WorkspaceClientBinding | undefined,
    ) => Effect.Effect<WorkspaceStatus, WorkspaceTargetError, R>,
    requestId?: string,
  ): Effect.fn.Return<WorkspaceStatus, WorkspaceTargetError, R> {
    const project = yield* store.read;
    const workspace = findWorkspace(project, selector);
    if (!project || !workspace) return yield* unknownWorkspace();
    const {
      machine,
      scope,
      info: { workspaceId },
    } = workspace;
    // A request ID only selects a stored request to ask about; it grants no authority or permission to resume.
    const request =
      requestId === undefined
        ? latestPending(project, workspaceId)
        : project.requests.find(
            (r) => r.intent.workspaceId === workspaceId && r.intent.requestId === requestId,
          );
    if (requestId !== undefined && !request) {
      return yield* new WorkspaceRequestError({
        reason: "unknown-request",
        message: "This workspace has no matching request.",
        remediation: "Use the request id from this workspace's receipt.",
      });
    }
    const query = {
      scope,
      machine,
      workspaceId,
      ...(request && { requestId: request.intent.requestId, method: request.intent.method }),
    };
    const binding = recordedBinding(project, workspace);
    const answer = yield* read(query, binding).pipe(
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          switch (statusFailureVerdict(cause, query, workspace.info)) {
            case "protocol":
              return yield* wrongAnswer();
            case "removed":
              yield* learnStatus(store, { workspace, request }, "removed");
              return yield* Effect.failCause(cause);
            case "failed":
              return yield* Effect.failCause(cause);
          }
        }),
      ),
    );
    // A concurrent retry may have advanced the request while status was in flight.
    const learned = yield* learnStatus(store, { workspace, request }, answer);
    const observed = learned?.preferredObservation
      ? { ...answer, workspace: learned.preferredObservation }
      : answer;
    if (!request || answer.pending?.delivery === "settled") return observed;
    if (learned?.request && pending(learned.request)) {
      const { intent, delivery } = learned.request;
      const checkpoint = answer.pending?.delivery === "unfinished";
      // An unknown reply may omit guidance, but explicit actions limit this status only.
      const actions = checkpoint || answer.next.length > 0 ? answer.next : recoveryActions(intent);
      return {
        ...observed,
        pending: checkpoint
          ? answer.pending
          : { requestId: intent.requestId, method: intent.method, delivery },
        next: allowedRecovery(learned, actions),
      };
    }
    if (!learned?.request || !observed.workspace) return { workspaceId, next: [] };
    const { pending: _pending, ...info } = observed.workspace;
    return { workspaceId, workspace: info, next: [] };
  });

  const request = (requestId: string) =>
    store.read.pipe(
      Effect.map((project) => project?.requests.find(({ intent }) => intent.requestId === requestId)),
    );

  return {
    bind,
    unbind,
    bindings: store.read.pipe(Effect.map((project) => project?.bindings ?? [])),
    list: store.read.pipe(Effect.map(recordedList)),
    lookup,
    request,
    status,
    recordFetch: (workspace: ClientWorkspace, headCommit: string) =>
      recordFetch(store, workspace, headCommit),
    mutate: <R, E extends WorkspaceMutationError>(input: ClientMutation, dispatch: WorkspaceDispatch<R, E>) =>
      dispatchRequest(store, input, dispatch),
  };
});
