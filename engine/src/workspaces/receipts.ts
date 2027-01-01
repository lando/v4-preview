import type { GitRepositoryError } from "@lando/git/repository-error";
import { isProviderError } from "@lando/redaction/provider-error";
import {
  WorkspaceAdmissionError,
  WorkspaceMachineError,
  WorkspaceNotFoundError,
  WorkspaceNotStartedError,
  WorkspaceRemoveRefusedError,
  WorkspaceSourceError,
  WorkspaceUnavailableError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import type { WorkspaceAction, WorkspaceInfo, WorkspaceReceipt } from "@lando/sdk/schema";
import { DateTime } from "effect";
import type { WorkspaceCapabilityError } from "./capabilities.ts";
import { guidance, unavailableRemediation, uncertainRemediation } from "./guidance.ts";
import type { WorkspaceIntent } from "./intent.ts";
import { ReplayedOwnerFailure, recordOwnerFailure } from "./owner-failure.ts";
import { presentRequestFailure, recordRequestFailure } from "./removal-authority.ts";
import { offerIn } from "./selectors.ts";
import type {
  RecordedInfo,
  RecordedReceipt,
  TargetFailure,
  TargetJournal,
  TargetState,
  TargetWorkspace,
} from "./state.ts";

export const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

type RecoveryAccess = "resume" | "retire" | "inspect";

/** Revocation is permanent, so a create or start under a revoked offer can only be retired. */
export const recoveryAccess = (state: TargetState, { method, scope }: WorkspaceIntent): RecoveryAccess =>
  (method === "create" || method === "start") && offerIn(state, scope.offer)?.state === "revoked"
    ? "retire"
    : "resume";

export const recoveryActions = (
  intent: Pick<WorkspaceIntent, "workspaceId" | "requestId" | "method">,
  access: RecoveryAccess = "resume",
): readonly WorkspaceAction[] => {
  const actions: readonly WorkspaceAction[] = [
    {
      kind: "inspect",
      id: "apps:workspace:status",
      args: { workspace: intent.workspaceId },
      flags: {},
      on: "client",
      reason: "learn-outcome",
    },
    {
      kind: "resume",
      id: `apps:workspace:${intent.method}`,
      args: {},
      flags: { request: intent.requestId },
      on: "client",
      reason: "resume-same-machine",
    },
  ];
  return access === "resume" ? actions : actions.filter(({ kind }) => kind !== "resume");
};

export const nextActions = (
  intent: WorkspaceIntent,
  journal: TargetJournal | undefined,
  {
    workspace,
    access = "resume",
  }: {
    readonly workspace?: Pick<WorkspaceInfo, "state" | "claim" | "branch"> | undefined;
    readonly access?: RecoveryAccess;
  } = {},
): readonly WorkspaceAction[] => {
  if (journal === undefined) return [];
  const recovery = recoveryActions(intent, access);
  if (
    access === "inspect" ||
    journal.state !== "checkpoint" ||
    workspace?.state !== "partial" ||
    (intent.method !== "create" && intent.method !== "start")
  )
    return recovery;
  const actions: WorkspaceAction[] = [];
  if (access === "resume" && workspace.branch !== undefined)
    actions.push({
      kind: "supersede",
      id: "apps:workspace:start",
      args: { workspace: intent.workspaceId },
      flags: {},
      on: "client",
      reason: "finish-partial",
    });
  if (workspace.claim !== undefined)
    actions.push({
      kind: "supersede",
      id: "apps:workspace:stop",
      args: { workspace: intent.workspaceId },
      flags: {},
      on: "client",
      reason: "release-held-claim",
    });
  return [...actions, ...recovery];
};

export const info = (
  item: TargetWorkspace,
  options: { readonly now: number; readonly fresh?: boolean },
): RecordedInfo => ({
  workspaceId: item.id,
  project: item.scope.projectId,
  machine: item.machine,
  name: item.name,
  state: item.state,
  generation: item.generation,
  ...(item.reason === undefined ? {} : { reason: item.reason }),
  commit: item.commit,
  ...(item.checkout === undefined ? {} : { branch: item.name }),
  ...(item.sandbox === undefined ? {} : { sandbox: item.sandbox }),
  ...(item.held ? { claim: item.claim } : {}),
  ...(item.activation === undefined
    ? {}
    : {
        trust: item.activation.trust,
        services: item.activation.services,
      }),
  ...(item.expiresAtMs === undefined ? {} : { expiresAt: iso(item.expiresAtMs) }),
  expired: item.expiresAtMs !== undefined && item.expiresAtMs <= options.now,
  observedAt: options.fresh ? iso(options.now) : item.updatedAt,
  fresh: options.fresh ?? false,
});

export const receipt = (
  intent: WorkspaceIntent,
  options: {
    readonly workspace?: RecordedInfo;
    readonly journal?: TargetJournal;
    readonly completed?: readonly string[];
    readonly warnings?: readonly string[];
    readonly access?: RecoveryAccess;
  } = {},
): RecordedReceipt => ({
  requestId: intent.requestId,
  workspaceId: intent.workspaceId,
  method: intent.method,
  machine: intent.machine,
  delivery: options.journal === undefined ? "settled" : "unfinished",
  ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
  ...(options.journal === undefined && options.completed === undefined
    ? {}
    : { completed: options.journal?.completed ?? options.completed }),
  ...(options.warnings === undefined || options.warnings.length === 0 ? {} : { warnings: options.warnings }),
  next: nextActions(intent, options.journal, options),
});

type ControllerFailure = Exclude<TargetFailure, { tag: "owner" }>;
type Presentation = [value?: WorkspaceReceipt, message?: string];
type PresentedFailure = ReturnType<typeof presentFailure>;
export function failureError(
  failure: ControllerFailure,
  ...presentation: Presentation
): Exclude<PresentedFailure, ReplayedOwnerFailure>;
export function failureError(failure: TargetFailure, ...presentation: Presentation): PresentedFailure;
export function failureError(failure: TargetFailure, ...presentation: Presentation) {
  return presentFailure(failure, ...presentation);
}

const presentFailure = (failure: TargetFailure, value?: WorkspaceReceipt, diagnostic?: string) => {
  const [defaultMessage, remediation] = guidance(failure, value);
  const message = diagnostic ?? defaultMessage;
  const props = { message, remediation, ...(value === undefined ? {} : { context: { receipt: value } }) };
  switch (failure.tag) {
    case "owner":
      return new ReplayedOwnerFailure({ ...props, _tag: failure.owner, reason: failure.reason });
    case "admission":
      return new WorkspaceAdmissionError({ ...props, reason: failure.reason });
    case "request":
      return presentRequestFailure(failure, props);
    case "machine":
      return new WorkspaceMachineError({
        ...props,
        reason: failure.reason,
        ...(failure.denial === undefined ? {} : { denial: failure.denial }),
      });
    case "start":
      return new WorkspaceNotStartedError({ ...props, reason: failure.reason });
    case "source":
      return new WorkspaceSourceError({ ...props, reason: failure.reason });
    case "remove":
      return new WorkspaceRemoveRefusedError({ ...props, reason: failure.reason });
    case "not-found":
      return new WorkspaceNotFoundError({ ...props, reason: failure.reason });
  }
};

const recordGitFailure = (reason: GitRepositoryError["reason"]): TargetFailure | undefined => {
  switch (reason) {
    case "not-a-repository":
      return { tag: "source", reason: "not-a-repository" };
    case "git-redirected":
      return { tag: "source", reason: "git-redirected" };
    case "commit-missing":
      return { tag: "source", reason: "commit-missing" };
    case "base-missing":
      return { tag: "source", reason: "base-missing" };
    case "incomplete-history":
      return { tag: "source", reason: "incomplete-history" };
    case "too-large":
      return { tag: "source", reason: "too-large" };
    case "invalid-bundle":
      return { tag: "source", reason: "invalid-bundle" };
    case "unstable":
      return { tag: "source", reason: "unstable" };
    case "unsupported-layout":
      return { tag: "source", reason: "not-a-repository" };
    case "path-conflict":
    case "ref-conflict":
      return recordRequestFailure("name-in-use");
    case "git-unavailable":
    case "git-failed":
    case "disk-unsupported":
    case "unrepresentable":
      return undefined;
    default:
      return reason satisfies never;
  }
};

export const recordable = (error: WorkspaceCapabilityError): TargetFailure | undefined => {
  switch (error._tag) {
    case "GitRepositoryError":
      return recordGitFailure(error.reason);
    case "WorkspaceAdmissionError":
      return { tag: "admission", reason: error.reason };
    case "WorkspaceRequestError":
      return recordRequestFailure(error.reason);
    case "WorkspaceMachineError":
      return {
        tag: "machine",
        reason: error.reason,
        ...(error.denial === undefined ? {} : { denial: error.denial }),
      };
    case "WorkspaceNotStartedError":
      return { tag: "start", reason: error.reason };
    case "WorkspaceSourceError":
      return { tag: "source", reason: error.reason };
    case "WorkspaceRemoveRefusedError":
      return { tag: "remove", reason: error.reason };
    case "WorkspaceNotFoundError":
      return { tag: "not-found", reason: error.reason };
    case "HostApprovalRequiredError":
    case "NoProviderInstalledError":
    case "ServiceNotReadyError":
      return recordOwnerFailure(error);
    default:
      return isProviderError(error) ? recordOwnerFailure(error) : undefined;
  }
};

const unavailableMessage = "A required workspace capability is not available on this installation.";
export const unavailable = (value?: WorkspaceReceipt, message = unavailableMessage) =>
  new WorkspaceUnavailableError({
    reason: "prerequisite-missing",
    message,
    remediation: unavailableRemediation(value),
    ...(value === undefined ? {} : { context: { receipt: value } }),
  });

export const unavailableRequest = (intent: WorkspaceIntent, journal?: TargetJournal) =>
  unavailable(
    journal === undefined ? { ...receipt(intent), delivery: "undelivered" } : receipt(intent, { journal }),
  );

// Only the controller can report observed contention or checkpoint uncertainty.
const controllerObservations = new WeakSet<WorkspaceCapabilityError>();
export const isControllerObservation = (error: WorkspaceCapabilityError) => controllerObservations.has(error);
const controllerObservation = <E extends WorkspaceCapabilityError>(error: E): E => {
  controllerObservations.add(error);
  return error;
};

export const uncertain = (value: WorkspaceReceipt) =>
  controllerObservation(
    new WorkspaceUncertainError({
      reason: "outcome-unknown",
      message:
        value.machine?.alias === "local"
          ? "Lando can't tell whether the interrupted step finished."
          : "The target could not prove whether the interrupted step completed.",
      remediation: uncertainRemediation(value),
      context: { receipt: value },
    }),
  );

export const contention = (
  reason: "in-progress" | "busy",
  value?: WorkspaceReceipt,
  uses?: WorkspaceInfo["uses"],
) => {
  const [message, remediation] = guidance({ tag: "admission", reason }, value);
  return controllerObservation(
    new WorkspaceAdmissionError({
      message,
      remediation,
      reason,
      ...(value === undefined ? {} : { context: { receipt: value } }),
      ...(uses === undefined ? {} : { uses }),
    }),
  );
};
