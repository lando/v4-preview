import type { WorkspaceInfo, WorkspaceStatus } from "@lando/sdk/schema";
import { tryWithExistingSharedLock } from "@lando/state-store/lock-probe";
import { Clock, Effect, Option, Schema } from "effect";
import { authorize, denied, gone } from "./admission.ts";
import type { ScopeAccess, WorkspaceSelection, WorkspaceTargetCapabilities } from "./capabilities.ts";
import {
  WorkspaceCommit,
  WorkspaceId,
  WorkspaceIdentifier,
  type WorkspaceIntent,
  WorkspaceScope,
} from "./intent.ts";
import type { TargetBucket } from "./journal.ts";
import { failureError, info, nextActions, recoveryAccess, recoveryActions } from "./receipts.ts";
import { guardRemovalAuthority } from "./removal-authority.ts";
import { allowedScope, offerIn, requestIn, sameScope, workspaceIn } from "./selectors.ts";
import type { TargetState, TargetWorkspace } from "./state.ts";
import type { TargetLocks } from "./target-locks.ts";
import { settledOutcome } from "./target-request-schema.ts";

export type TargetContext = {
  readonly bucket: TargetBucket;
  readonly locks: TargetLocks;
  readonly capabilities: WorkspaceTargetCapabilities;
};

export const readAccess = (input: ScopeAccess, id?: string) =>
  Schema.is(WorkspaceScope)(input.scope) &&
  (id === undefined || Schema.is(WorkspaceId)(id)) &&
  (input.origin.origin !== "ssh" ||
    (input.origin.installationId === input.scope.installationId && input.scope.offer !== undefined));

export const scopedWorkspace = Effect.fnUntraced(function* (
  state: TargetState | null,
  input: ScopeAccess & WorkspaceSelection,
  retirement: boolean,
) {
  if (!readAccess(input, input.workspaceId)) return yield* failureError(denied("unknown-workspace"));
  const item = state && workspaceIn(state, input.workspaceId);
  if (!item || !allowedScope(input, item.scope, retirement)) {
    const goneHere = state?.tombstones.some(
      (row) => row.id === input.workspaceId && allowedScope(input, row.scope, retirement),
    );
    return yield* failureError(
      goneHere
        ? gone
        : input.origin.origin === "ssh"
          ? denied("unknown-workspace")
          : { tag: "not-found", reason: "unknown" },
    );
  }
  return item;
});

const observe = (context: TargetContext, input: ScopeAccess, item: TargetWorkspace, now: number) =>
  Effect.scoped(
    Effect.gen(function* (): Effect.fn.Return<
      WorkspaceInfo,
      import("@lando/sdk/errors").StateStoreError,
      import("effect").Scope.Scope
    > {
      const uses = yield* context.locks.transients.counts(item.id);
      const observation =
        context.capabilities.lifecycle === undefined || item.worktree === undefined
          ? undefined
          : yield* Effect.result(context.capabilities.lifecycle.observe(item));
      const runtime = observation?._tag === "Success" ? observation.success.runtime : "unknown";
      const state =
        runtime === "running" && item.state === "stopped"
          ? "running"
          : (runtime === "absent" || runtime === "stopped") && item.state === "running"
            ? "stopped"
            : item.state;
      return {
        ...info(item, { now, fresh: runtime !== "unknown" }),
        ...(input.origin.origin === "native" && input.origin.surface === "cli" && item.worktree
          ? { directory: item.worktree.root }
          : {}),
        state,
        uses,
      };
    }),
  ).pipe(guardRemovalAuthority);

/** Observation holds no workspace lock, so `next` comes from the latest record of the same generation. */
const observedActions = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  intent: WorkspaceIntent,
  generation: number,
) {
  const latest = yield* bucket.get;
  const item = latest && workspaceIn(latest, intent.workspaceId);
  const journal = latest && requestIn(latest, intent.scope, intent.requestId)?.result;
  if (!latest || item?.generation !== generation || !journal || journal.state === "settled")
    return recoveryActions(intent, "inspect");
  return nextActions(intent, journal, {
    workspace: info(item, { now: yield* Clock.currentTimeMillis }),
    access: recoveryAccess(latest, intent),
  });
});

export const makeTargetReads = (context: TargetContext) => ({
  status: Effect.fnUntraced(function* (
    input: ScopeAccess &
      WorkspaceSelection & { readonly requestId?: string; readonly method?: WorkspaceIntent["method"] },
  ): Effect.fn.Return<WorkspaceStatus, import("./capabilities.ts").WorkspaceTargetError> {
    if (
      !readAccess(input, input.workspaceId) ||
      (input.requestId !== undefined && !Schema.is(WorkspaceIdentifier)(input.requestId))
    ) {
      return yield* failureError(denied("unknown-workspace"));
    }
    const state = yield* context.bucket.get;
    const item = state && workspaceIn(state, input.workspaceId);
    const removed = state?.tombstones.find((row) => row.id === input.workspaceId);
    const subject = item ?? removed;
    if (subject && !allowedScope(input, subject.scope, true))
      return yield* failureError(denied("unknown-workspace"));
    const known =
      state && input.requestId !== undefined ? requestIn(state, input.scope, input.requestId) : undefined;
    const request = known?.intent.workspaceId === input.workspaceId ? known : undefined;
    if (
      removed &&
      (removed.completingRequest !== request?.intent.requestId ||
        !sameScope(removed.completingScope, input.scope))
    ) {
      return yield* failureError(gone);
    }
    const failure = authorize(state, { ...input, retirement: true });
    if (failure && !request) return yield* failureError(failure);
    if (!item && !request && input.requestId === undefined)
      return yield* failureError(
        input.origin.origin === "ssh" ? denied("unknown-workspace") : { tag: "not-found", reason: "unknown" },
      );
    const now = yield* Clock.currentTimeMillis;
    const unfinished = request?.result.state === "settled" ? undefined : request?.result;
    const superseded =
      unfinished !== undefined &&
      (!item ||
        item.generation !== unfinished.generation ||
        item.currentRequest !== request?.intent.requestId);
    const journal = superseded ? undefined : unfinished;
    const base =
      item && !failure
        ? yield* observe(context, input, item, now)
        : request?.result.state === "settled"
          ? request.result.receipt.workspace
          : undefined;
    const git = context.capabilities.git;
    const head =
      item && base && !failure && git !== undefined && item.worktree !== undefined
        ? yield* context.locks.repositorySentinel(item.repository.commonDir).pipe(
            Effect.flatMap((path) =>
              path === undefined
                ? Effect.succeedNone
                : tryWithExistingSharedLock(path, Effect.scoped(git.head(item)).pipe(guardRemovalAuthority)),
            ),
            Effect.map(Option.getOrUndefined),
            Effect.result,
          )
        : undefined;
    const unknown =
      !request && input.requestId !== undefined && input.method !== undefined
        ? { requestId: input.requestId, method: input.method, delivery: "unknown" as const }
        : undefined;
    let next: WorkspaceStatus["next"] = [];
    if (request) {
      const { intent } = request;
      const activation = intent.method === "create" || intent.method === "start";
      next =
        journal && activation && !failure
          ? yield* observedActions(context.bucket, intent, journal.generation)
          : nextActions(intent, journal, { workspace: base, access: failure ? "inspect" : "resume" });
    } else if (state && (unknown?.method === "create" || unknown?.method === "start")) {
      const offer = offerIn(state, input.scope.offer);
      if (offer) {
        // An offer can be revoked (and retired with its last workspace) during observation.
        const latest = offer.state === "active" && base ? yield* context.bucket.get : state;
        if (!latest || offerIn(latest, offer)?.state !== "active") {
          const { requestId, method } = unknown;
          next = recoveryActions({ workspaceId: input.workspaceId, requestId, method }, "inspect");
        }
      }
    }
    return {
      workspaceId: input.workspaceId,
      ...(base
        ? {
            workspace: {
              ...base,
              ...(head?._tag === "Success" && Schema.is(WorkspaceCommit)(head.success)
                ? { headCommit: head.success }
                : {}),
              ...(request && journal
                ? { pending: { requestId: request.intent.requestId, method: request.intent.method } }
                : {}),
            },
          }
        : {}),
      ...(request
        ? {
            pending: {
              requestId: request.intent.requestId,
              method: request.intent.method,
              delivery: request.result.state === "settled" || superseded ? "settled" : "unfinished",
              ...(request.result.state === "settled"
                ? {
                    outcome: settledOutcome(request.result),
                    ...(request.result.receipt.completed
                      ? { completed: request.result.receipt.completed }
                      : {}),
                  }
                : { completed: request.result.completed, ...(superseded ? { outcome: "stale" } : {}) }),
            },
          }
        : unknown && { pending: unknown }),
      next,
    };
  }),
  list: Effect.fnUntraced(function* (input: ScopeAccess) {
    if (!readAccess(input)) return yield* failureError(denied("unknown-workspace"));
    const state = yield* context.bucket.get;
    const failure = authorize(state, { ...input, retirement: true });
    if (failure) return yield* failureError(failure);
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(
      (state?.workspaces ?? []).filter((item) => allowedScope(input, item.scope, true)),
      (item) => observe(context, input, item, now),
    );
  }),
});
