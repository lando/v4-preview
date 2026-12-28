import type { LandofileEventName } from "@lando/sdk/schema";
import type {
  EnvironmentValueResolver,
  RuntimeProviderRegistry,
  ToolingEngine,
  ToolingEngineResult,
} from "@lando/sdk/services";
import { Effect } from "effect";

import { ApprovalsSettled } from "../project-approval/authorize.ts";
import type { EventRuntimeError } from "../tooling/event-errors.ts";
import { runAppEvent } from "./events.ts";
import {
  type CompiledTooling,
  type ExecuteToolingInput,
  type PrepareContainerStep,
  type ToolingExecutionError,
  executeToolingInvocations,
} from "./tooling-compile.ts";

const bracket = (lookupKey: string, position: "pre" | "post"): LandofileEventName =>
  `${position}-${lookupKey}` as LandofileEventName;

export interface BracketedInvocationsInput<E = never> extends ExecuteToolingInput<E> {
  /** Effective-tooling key the `pre-`/`post-` bracket names derive from. */
  readonly lookupKey: string;
  readonly bracketService: CompiledTooling["bracketService"];
  readonly signal?: AbortSignal;
}

/**
 * Runs compiled invocations between their `pre-<task>` and `post-<task>` brackets.
 *
 * Ordering follows command semantics: a failing pre bracket prevents the body, and a body
 * that exits non-zero prevents the post bracket while still returning its exit code as the
 * task result. Only top-level entry points bracket. An event `task:` step is an inline
 * invocation and calls `executeToolingInvocations` directly so it never re-brackets.
 *
 * Bracket container steps prepare their idle targets exactly like the body, so `started` and
 * `parked` list every service the pre steps, the body, and the post steps brought up, in that order.
 */
export const runBracketedInvocations = Effect.fnUntraced(function* <E = never>(
  input: BracketedInvocationsInput<E>,
): Effect.fn.Return<
  ToolingEngineResult,
  ToolingExecutionError | EventRuntimeError | E,
  ToolingEngine | RuntimeProviderRegistry | EnvironmentValueResolver
> {
  const started: string[] = [];
  const parked: string[] = [];
  const record = (prepared: {
    readonly started?: ReadonlyArray<string> | undefined;
    readonly parked?: ReadonlyArray<string> | undefined;
  }) => {
    for (const name of prepared.started ?? []) if (!started.includes(name)) started.push(name);
    for (const name of prepared.parked ?? []) if (!parked.includes(name)) parked.push(name);
  };
  const prepare = input.prepareContainerStep;
  const settled = yield* ApprovalsSettled;
  const prepareBracketStep: PrepareContainerStep<E> | undefined =
    prepare === undefined
      ? undefined
      : (provider, step) =>
          prepare(provider, { ...step, bracket: true }).pipe(
            Effect.tap((prepared) => Effect.sync(() => record(prepared))),
            // The step may only check, but starting its idle app asks like any other start.
            Effect.provideService(ApprovalsSettled, settled),
          );
  const eventOptions = {
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(prepareBracketStep === undefined ? {} : { prepareContainerStep: prepareBracketStep }),
    defaultService: input.bracketService,
  };
  yield* runAppEvent(input.plan, bracket(input.lookupKey, "pre"), undefined, eventOptions);
  const result = yield* executeToolingInvocations(input);
  record(result);
  if (result.exitCode === 0)
    yield* runAppEvent(input.plan, bracket(input.lookupKey, "post"), undefined, eventOptions);
  const [first, ...more] = started;
  const [firstParked, ...moreParked] = parked;
  return {
    ...result,
    ...(first === undefined ? {} : { started: [first, ...more] }),
    ...(firstParked === undefined ? {} : { parked: [firstParked, ...moreParked] }),
  };
});
