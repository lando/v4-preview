import { shellArg } from "@lando/paths/shell-quote";
import {
  WorkspaceMachineError,
  WorkspaceNotFoundError,
  WorkspaceRemoveRefusedError,
  WorkspaceRequestError,
} from "@lando/sdk/errors";
import { Effect, Option, Schema } from "effect";
import {
  type ClientProject,
  type ClientRequest,
  type ClientStore,
  type ClientWorkspace,
  recordedBinding,
  workspaceClientRequestTransitions,
} from "./client-state.ts";
import { WorkspaceIntent, intentDigest } from "./intent.ts";

type Assigned = "scope" | "machine" | "requestId" | "workspaceId" | "generation";
type RequestFor<I extends WorkspaceIntent> = I extends { readonly method: "create" }
  ? Omit<I, Assigned> & { readonly machine?: string }
  : Omit<I, Assigned | "name"> & { readonly workspace: string };
type Fresh = RequestFor<WorkspaceIntent>;
type Retry<T extends Fresh> = T extends Fresh
  ? Pick<T, "method"> & Partial<T> & { readonly requestId: string }
  : never;
export type ClientMutation = Fresh | Retry<Fresh>;

export const findWorkspace = (project: ClientProject | undefined, selector: string) =>
  project?.workspaces.find(({ info }) => info.workspaceId === selector) ??
  project?.workspaces.find(({ info }) => info.name === selector);

export const unknownWorkspace = () =>
  new WorkspaceNotFoundError({
    reason: "unknown",
    message: "This project has no matching workspace.",
    remediation: "Run `lando workspace:list` to see the workspaces in this project.",
  });

const changed = () =>
  new WorkspaceRequestError({
    reason: "intent-changed",
    message: "The supplied inputs differ from the recorded workspace request.",
    remediation: "Resume with only --request, or start a new request for the changed inputs.",
  });

const invalidState = (workspace: string) =>
  new WorkspaceRequestError({
    reason: "invalid-state",
    message: "This request cannot proceed from the recorded workspace state.",
    remediation: `Run \`lando workspace:status ${shellArg(workspace)}\`, then use the commands it offers.`,
  });

const resume = Effect.fnUntraced(function* (project: ClientProject, input: Retry<Fresh>) {
  const request = project.requests.find(({ intent }) => intent.requestId === input.requestId);
  if (!request) {
    return yield* new WorkspaceRequestError({
      reason: "unknown-request",
      message: "This project has no matching request.",
      remediation: "Use the request id from the receipt in the original checkout.",
    });
  }
  const { intent } = request;
  if (
    intent.method !== input.method ||
    ("workspace" in input && input.workspace !== intent.workspaceId && input.workspace !== intent.name) ||
    ("machine" in input && input.machine !== intent.machine.alias)
  ) {
    return yield* changed();
  }
  const proposed = Schema.decodeUnknownOption(WorkspaceIntent)({
    ...intent,
    ...input,
    machine: intent.machine,
  });
  if (Option.isNone(proposed) || intentDigest(proposed.value) !== request.digest) return yield* changed();
  const step = workspaceClientRequestTransitions.step("resume", request.delivery);
  if (step._tag === "Illegal") return yield* invalidState(intent.name);
  const binding = recordedBinding(project, intent);
  const workspace = project.workspaces.find(({ info }) => info.workspaceId === intent.workspaceId);
  if (request.delivery === "settled") return { project, result: { request, binding, workspace } };
  const resumed = { ...request, dispatchSequence: (request.dispatchSequence ?? 1) + 1 };
  const requests = project.requests.map((item) => (item === request ? resumed : item));
  return { project: { ...project, requests }, result: { request: resumed, binding, workspace } };
});

const reserve = Effect.fnUntraced(function* (project: ClientProject, input: Fresh, installationId: string) {
  let workspace: ClientWorkspace;
  switch (input.method) {
    case "create": {
      if (project.workspaces.some(({ info }) => info.name === input.name)) {
        return yield* new WorkspaceRequestError({
          reason: "name-in-use",
          message: "An active or pending workspace already has this name in this project.",
          remediation: "Run `lando workspace:list` to find it or choose another name.",
        });
      }
      const alias = input.machine ?? "local";
      const binding = project.bindings.find((b) => b.alias === alias);
      if (alias !== "local" && !binding) {
        return yield* new WorkspaceMachineError({
          reason: "not-bound",
          message: "This machine is not bound to this project.",
          remediation: "Run `lando workspace:machine:add` in this checkout first.",
        });
      }
      const { projectId } = project;
      workspace = {
        machine: { alias, installationId: binding?.installationId ?? installationId },
        scope: { installationId, projectId, ...(binding && { offer: binding.offer }) },
        info: {
          workspaceId: `ws_${crypto.randomUUID()}`,
          project: projectId,
          name: input.name,
          machine: alias,
          state: "pending",
          commit: input.commit,
          expired: false,
          fresh: false,
        },
        revision: 0,
      };
      break;
    }
    case "start":
    case "remove":
    case "stop": {
      const found = findWorkspace(project, input.workspace);
      if (!found) return yield* unknownWorkspace();
      if (found.info.generation === undefined || found.scope.installationId !== installationId) {
        return yield* invalidState(found.info.name);
      }
      if (input.method === "remove" && input.includeIgnored && found.scope.offer) {
        return yield* new WorkspaceRemoveRefusedError({
          reason: "not-host",
          message: "Ignored files may only be removed on the hosting machine.",
          remediation: "Run the removal on the host, or omit --include-ignored.",
        });
      }
      if (
        input.method === "remove" &&
        input.preservedCommit !== undefined &&
        input.preservedCommit !== (found.info.headCommit ?? found.lastFetchedCommit ?? found.info.commit)
      ) {
        return yield* new WorkspaceRemoveRefusedError({
          reason: "changed",
          message:
            "The supplied preserved commit does not match the client's recorded workspace commit. This removal was not submitted.",
          remediation:
            "Refresh with `lando workspace:status` and follow any pending recovery. If the workspace is running or stopped and its current head is not preserved, use `lando workspace:fetch`. Start a fresh removal only once the app is stopped, the work is preserved, and no removal is pending.",
        });
      }
      workspace = found;
      break;
    }
    default:
      return input satisfies never;
  }
  const { scope, machine, info } = workspace;
  const parsed = Schema.decodeUnknownOption(WorkspaceIntent)({
    ...input,
    requestId: `req_${crypto.randomUUID()}`,
    scope,
    machine,
    name: info.name,
    workspaceId: info.workspaceId,
    generation: info.generation ?? 0,
  });
  if (Option.isNone(parsed)) return yield* invalidState(info.name);
  const intent = parsed.value;
  const step = workspaceClientRequestTransitions.step("reserve", "absent");
  if (step._tag !== "Advance" || step.to === "absent") return yield* invalidState(info.name);
  const request: ClientRequest = { intent, digest: intentDigest(intent), delivery: step.to };
  return {
    project: {
      ...project,
      workspaces: input.method === "create" ? [...project.workspaces, workspace] : project.workspaces,
      requests: [...project.requests, request],
    },
    result: { request, binding: recordedBinding(project, intent), workspace },
  };
});

export const prepareRequest = Effect.fnUntraced(function* (store: ClientStore, input: ClientMutation) {
  if ("requestId" in input) return yield* store.edit((project) => resume(project, input));
  const installationId = yield* store.installation;
  return yield* store.edit((project) => reserve(project, input, installationId));
});
