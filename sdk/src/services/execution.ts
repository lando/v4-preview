import { Context, type Effect, type Scope } from "effect";
import type { ExecutionPolicyError, ExecutionSessionClosedError } from "../errors/index.ts";
import type { ExecutionSessionOptions } from "../execution/contracts.ts";
import type { ExecutionSession } from "../execution/handles.ts";

/** Non-replaceable. The runtime owns composition and the calling scope owns the session. */
export class ExecutionSessionService extends Context.Service<
  ExecutionSessionService,
  {
    readonly open: (
      options: ExecutionSessionOptions,
    ) => Effect.Effect<ExecutionSession, ExecutionPolicyError | ExecutionSessionClosedError, Scope.Scope>;
  }
>()("@lando/core/ExecutionSessionService") {}
