import type { LandofileEventName } from "@lando/sdk/schema";
import type {
  EnvironmentValueResolver,
  RuntimeProviderRegistry,
  ToolingEngine,
  ToolingEngineResult,
} from "@lando/sdk/services";
import { Effect } from "effect";

import type { EventRuntimeError } from "../tooling/event-errors.ts";
import { runAppEvent } from "./events.ts";
import {
  type ExecuteToolingInput,
  type ToolingExecutionError,
  executeToolingInvocations,
} from "./tooling-compile.ts";

const bracket = (lookupKey: string, position: "pre" | "post"): LandofileEventName =>
  `${position}-${lookupKey}` as LandofileEventName;

export interface BracketedInvocationsInput<E = never> extends ExecuteToolingInput<E> {
  /** Effective-tooling key the `pre-`/`post-` bracket names derive from. */
  readonly lookupKey: string;
  readonly signal?: AbortSignal;
}

/**
 * Runs compiled invocations between their `pre-<task>` and `post-<task>` brackets.
 *
 * Ordering follows command semantics: a failing pre bracket prevents the body, and a body
 * that exits non-zero prevents the post bracket while still returning its exit code as the
 * task result. Only top-level entry points bracket. An event `task:` step is an inline
 * invocation and calls `executeToolingInvocations` directly so it never re-brackets.
 */
export const runBracketedInvocations = Effect.fnUntraced(function* <E = never>(
  input: BracketedInvocationsInput<E>,
): Effect.fn.Return<
  ToolingEngineResult,
  ToolingExecutionError | EventRuntimeError | E,
  ToolingEngine | RuntimeProviderRegistry | EnvironmentValueResolver
> {
  yield* runAppEvent(input.plan, bracket(input.lookupKey, "pre"), undefined, input.signal);
  const result = yield* executeToolingInvocations(input);
  if (result.exitCode === 0)
    yield* runAppEvent(input.plan, bracket(input.lookupKey, "post"), undefined, input.signal);
  return result;
});
