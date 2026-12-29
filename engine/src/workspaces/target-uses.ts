import { mapFailures, withDeadline } from "@lando/sdk/command-result";
import {
  WorkspaceExecError,
  WorkspaceExportError,
  type WorkspaceNotStartedError,
  WorkspacePreviewError,
  WorkspaceRunError,
  WorkspaceUncertainError,
  WorkspaceUseEndedError,
} from "@lando/sdk/errors";
import { Cause, Clock, Effect, Option, type Scope } from "effect";
import { authorize, invalidState, offerPolicy } from "./admission.ts";
import type {
  ScopeAccess,
  WorkspaceCapabilityError,
  WorkspaceSelection,
  WorkspaceUseKind,
} from "./capabilities.ts";
import { contention, failureError, unavailable } from "./receipts.ts";
import { guardRemovalAuthority } from "./removal-authority.ts";
import { offerIn } from "./selectors.ts";
import { quiesced, stopped } from "./settlement.ts";
import type { TargetState, TargetWorkspace } from "./state.ts";
import { type TargetContext, scopedWorkspace } from "./target-reads.ts";

type Mode = "export" | WorkspaceUseKind;
type Use = ScopeAccess & WorkspaceSelection & { readonly kind: Mode; readonly hostSession?: boolean };
type UseRefusal =
  | WorkspaceNotStartedError
  | (Pick<WorkspaceNotStartedError, "message" | "remediation" | "context"> & {
      readonly reason: "not-running";
    });

const useRefusal = (kind: Exclude<WorkspaceUseKind, "fetch">, refusal: UseRefusal) => {
  const { reason, message, remediation, context } = refusal;
  if (reason === "start-failed") return refusal;
  const details = { message, remediation, ...(context === undefined ? {} : { context }) };
  switch (kind) {
    case "run":
      return new WorkspaceRunError({ ...details, reason });
    case "exec":
    case "attach":
      return new WorkspaceExecError({ ...details, reason });
    case "preview":
      return reason === "agent-not-permitted" ? refusal : new WorkspacePreviewError({ ...details, reason });
  }
};

const ended = (reason: WorkspaceUseEndedError["reason"]) =>
  new WorkspaceUseEndedError({
    reason,
    message: "The workspace use ended because it is no longer eligible.",
    remediation: "Check workspace status before opening a new session.",
  });

const transientObservationFailure = (error: WorkspaceCapabilityError) =>
  error._tag === "ProviderUnavailableError" ||
  (error._tag === "StateStoreError" &&
    (error.reason === "io" || (error.reason === "lock" && error.lockFailure === "timeout")));

const exportNotStopped = () =>
  new WorkspaceExportError({
    reason: "not-stopped",
    message: "The workspace is not stopped with file sync drained.",
    remediation: "Stop the workspace before exporting it.",
  });

const useNotRunning = (kind: Exclude<WorkspaceUseKind, "fetch">) =>
  useRefusal(kind, {
    reason: "not-running",
    message: "The workspace app is not running.",
    remediation: "Start the workspace before retrying.",
  });

const checkInterval = "5 seconds";
const poll = Effect.fnUntraced(function* <E, R>(check: Effect.Effect<void, E, R>) {
  while (true) {
    yield* Effect.sleep(checkInterval);
    yield* check;
  }
});

const pollRuntime = Effect.fnUntraced(function* <E, R>(check: Effect.Effect<void, E, R>) {
  // Pace successful checks without postponing a terminal observation; a timeout joins the probe.
  const cycle = (deadline: typeof checkInterval | "10 seconds") =>
    Effect.all([withDeadline(check, deadline), Effect.sleep(checkInterval)], { concurrency: 2 }).pipe(
      Effect.map(([result]) => result),
    );
  yield* Effect.sleep(checkInterval);
  while (true) {
    if ((yield* cycle(checkInterval))._tag === "TimedOut" && (yield* cycle("10 seconds"))._tag === "TimedOut")
      return yield* new WorkspaceUncertainError({
        reason: "outcome-unknown",
        message:
          "The session ended because the workspace runtime could not be observed before the retry deadline.",
        remediation: "Check workspace status before opening a new session.",
      });
  }
});

export const makeTargetUses = (context: TargetContext) => ({
  /** The owner performs the actual task/exec/session/transfer in this scope; transport drop interrupts it. */
  withUse: Effect.fnUntraced(function* <A, E, R>(
    input: Use,
    use: (workspace: TargetWorkspace) => Effect.Effect<A, E, R | Scope.Scope>,
  ) {
    const { kind } = input;
    const retirement = kind === "fetch" || kind === "export";
    const { lifecycle, git } = context.capabilities;
    const start = yield* context.bucket.get;
    yield* scopedWorkspace(start, input, retirement);
    if (!lifecycle || (retirement && !git)) return yield* unavailable();
    const permission: "preview" | "host-session" | undefined =
      kind === "preview" ? "preview" : kind === "attach" && input.hostSession ? "host-session" : undefined;
    const access = { ...input, retirement, ...(permission === undefined ? {} : { permission }) };
    const runWorkspace = Effect.fnUntraced(
      function* (workspace: TargetWorkspace, state: TargetState | null) {
        const denial = authorize(state, access);
        if (denial !== undefined) return yield* failureError(denial);
        const offer = state && offerIn(state, workspace.scope.offer);
        const policy = offerPolicy(offer ?? undefined, input.origin);
        if (workspace.worktree === undefined) return yield* failureError(invalidState);
        switch (kind) {
          case "fetch":
            if (workspace.state !== "running" && workspace.state !== "stopped")
              return yield* failureError(invalidState);
            yield* context.locks.transients.mark(workspace.id, "fetch");
            return yield* context.locks.repository(
              workspace.repository.commonDir,
              "shared",
              Effect.scoped(use(workspace)),
            );
          case "export":
            if (workspace.state !== "stopped") return yield* exportNotStopped();
            return yield* context.locks.repository(
              workspace.repository.commonDir,
              "shared",
              Effect.scoped(
                Effect.gen(function* () {
                  if (!quiesced(yield* Effect.scoped(lifecycle.observe(workspace))))
                    return yield* exportNotStopped();
                  return yield* use(workspace);
                }),
              ),
            );
          case "run":
          case "exec":
          case "attach":
          case "preview": {
            const checkExpiry = Effect.gen(function* () {
              if (
                kind === "preview" &&
                workspace.expiresAtMs !== undefined &&
                workspace.expiresAtMs <= (yield* Clock.currentTimeMillis)
              )
                return yield* ended("expired");
            });
            if (workspace.state !== "running") return yield* useNotRunning(kind);
            yield* checkExpiry;
            const approval = Effect.scoped(lifecycle.authorizeUse(workspace, { ...policy, kind }));
            const grant = yield* context.locks
              .repository(workspace.repository.commonDir, "shared", approval)
              .pipe(
                mapFailures((error) =>
                  error._tag === "WorkspaceNotStartedError" ? useRefusal(kind, error) : error,
                ),
              );
            yield* context.locks.transients.mark(workspace.id, kind);

            const checkGrant = Effect.scoped(grant.check).pipe(
              Effect.flatMap((valid) => (valid ? Effect.void : Effect.fail(ended("approval-revoked")))),
            );
            const checkOfferAndExpiry = Effect.gen(function* () {
              if (authorize(yield* context.bucket.get, access) !== undefined) return yield* ended("revoked");
              yield* checkExpiry;
            });
            const checkRuntime = Effect.gen(function* () {
              const observation = yield* Effect.scoped(lifecycle.observe(workspace)).pipe(
                Effect.asSome,
                Effect.catchCause((cause) =>
                  cause.reasons.every(
                    (reason) => Cause.isFailReason(reason) && transientObservationFailure(reason.error),
                  )
                    ? Effect.succeedNone
                    : Effect.failCause(cause),
                ),
              );
              if (Option.isSome(observation) && stopped(observation.value))
                return yield* ended("app-stopped");
            });
            const dispatch = Effect.scoped(
              Effect.gen(function* () {
                const currentDenial = authorize(yield* context.bucket.get, access);
                if (currentDenial !== undefined) return yield* failureError(currentDenial);
                yield* checkExpiry;
                yield* checkGrant;
                if ((yield* Effect.scoped(lifecycle.observe(workspace))).runtime !== "running")
                  return yield* useNotRunning(kind);
                return yield* Effect.raceFirst(use(workspace), pollRuntime(checkRuntime));
              }),
            );
            const refreshApproval = Effect.gen(function* () {
              // Contention defers Git inspection, not the check of the admitted grant.
              const checked = yield* context.locks.tryRepositoryRead(
                workspace.repository.commonDir,
                approval,
              );
              if (Option.isSome(checked))
                yield* checked.value.pipe(
                  mapFailures((error) =>
                    error._tag === "HostApprovalRequiredError" ||
                    (error._tag === "WorkspaceNotStartedError" && error.reason === "approval-required")
                      ? ended("approval-revoked")
                      : error,
                  ),
                );
            });
            return yield* Effect.raceFirst(
              dispatch,
              Effect.raceFirst(
                poll(checkOfferAndExpiry),
                Effect.raceFirst(poll(checkGrant), poll(refreshApproval)),
              ),
            );
          }
        }
      },
      Effect.scoped,
      guardRemovalAuthority,
    );
    const run = Effect.gen(function* () {
      const state = yield* context.bucket.get;
      const workspace = yield* scopedWorkspace(state, input, retirement);
      return yield* runWorkspace(workspace, state);
    });
    const result = yield* context.locks.workspace(
      input.workspaceId,
      kind === "export" ? "exclusive" : "shared",
      run,
    );
    if (Option.isSome(result)) return yield* result.value;
    return yield* contention("busy", undefined, yield* context.locks.transients.counts(input.workspaceId));
  }),
});
