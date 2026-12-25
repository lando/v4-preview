import type { LandoEvent } from "@lando/sdk/services";
import { Effect, absurd } from "effect";

import { isProvisionalStartupCommand, provisionalTitleFrame } from "./task-tree-provisional.ts";
import {
  type TaskTreeSession,
  applyLifecycleBoundary,
  markSessionCommitted,
  openArmedSession,
} from "./task-tree-session.ts";

export type SessionSubstrate = {
  readonly color: boolean;
  readonly consume: (event: LandoEvent) => Effect.Effect<void>;
  readonly openSession: (commandId: string) => void;
  readonly closeSession: () => ReadonlyArray<string>;
  readonly viewModel: { readonly expandedTaskId: string | undefined; collapse(): void };
  readonly controller: {
    exitFullTail(): Promise<void>;
    commitScrollback(text: string): void;
    rememberScrollback(text: string): void;
    setFooter(lines: ReadonlyArray<string>): void;
    clearFooter(): void;
    dispose(): Promise<void>;
  };
  readonly transcriptTail: { readonly close: Effect.Effect<void> };
};

export const commitOpenSession = Effect.fnUntraced(function* <E>(
  session: TaskTreeSession,
  substrate: SessionSubstrate | undefined,
  recordFailure: (cause: unknown) => E,
): Effect.fn.Return<TaskTreeSession> {
  if (substrate === undefined || session.kind !== "open" || session.committed) return session;
  if (substrate.viewModel.expandedTaskId !== undefined) {
    yield* Effect.tryPromise({
      try: () => substrate.controller.exitFullTail(),
      catch: recordFailure,
    }).pipe(Effect.ignore);
    yield* substrate.transcriptTail.close;
    substrate.viewModel.collapse();
  }
  // A session with nothing left to show erases its title; otherwise its last frame is released.
  if (substrate.closeSession().length === 0) substrate.controller.clearFooter();
  else substrate.controller.setFooter([]);
  return markSessionCommitted(session);
});

const paintProvisional = Effect.fnUntraced(function* (
  session: TaskTreeSession,
  active: SessionSubstrate | undefined,
  acquire: Effect.Effect<SessionSubstrate | undefined>,
): Effect.fn.Return<void> {
  if (session.kind !== "armed" || !isProvisionalStartupCommand(session.commandId)) return;
  const substrate = active ?? (yield* acquire);
  if (substrate === undefined) return;
  substrate.controller.setFooter(provisionalTitleFrame(session.commandId, substrate.color));
});

const consumeActive = Effect.fnUntraced(function* (
  event: LandoEvent,
  session: TaskTreeSession,
  active: SessionSubstrate,
): Effect.fn.Return<TaskTreeSession> {
  let next = session;
  if (event._tag === "task.tree.start" && next.kind === "armed") {
    const commandId = next.commandId;
    next = openArmedSession(next);
    active.openSession(commandId);
  }
  yield* active.consume(event);
  return next;
});

export const routeSessionEvent = Effect.fnUntraced(function* <E>(
  event: LandoEvent,
  session: TaskTreeSession,
  active: SessionSubstrate | undefined,
  acquire: Effect.Effect<SessionSubstrate | undefined>,
  line: (event: LandoEvent) => Effect.Effect<void>,
  recordFailure: (cause: unknown) => E,
): Effect.fn.Return<{ readonly session: TaskTreeSession }> {
  const boundary = applyLifecycleBoundary(session, event);
  switch (boundary.action) {
    case "none":
      break;
    case "arm":
      yield* paintProvisional(boundary.session, active, acquire);
      return { session: boundary.session };
    case "commit":
      return { session: yield* commitOpenSession(boundary.session, active, recordFailure) };
    case "clear":
      // A provisional title is not a completed task tree: erase it rather than
      // releasing the inline rows into scrollback.
      if (active !== undefined) active.controller.clearFooter();
      return { session: boundary.session };
    case "ignore":
      return { session: boundary.session };
    default:
      return absurd<never>(boundary.action);
  }
  if (active !== undefined) {
    return { session: yield* consumeActive(event, session, active) };
  }
  if (event._tag !== "task.tree.start") {
    yield* line(event);
    return { session };
  }
  const substrate = yield* acquire;
  if (substrate === undefined) {
    yield* line(event);
    return { session };
  }
  return { session: yield* consumeActive(event, session, substrate) };
});
