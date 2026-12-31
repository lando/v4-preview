import { annotateFailureContext, failureOutcomeFromCause } from "@lando/sdk/command-result";
import {
  LandofileEventInvocationDepthError,
  LandofileEventLifecycleReentryError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import type { AppId, AppPlan, LandofileEventName } from "@lando/sdk/schema";
import { type Cause, Context, Effect, Option } from "effect";
import { REENTRY_REMEDIATION, reenteredEvent } from "../commands/event-command-policy.ts";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { scratchProjectRoot } from "../scratch-app/identity.ts";
import { EventCommandExecutor } from "../services/event-command-executor.ts";
import type { ResolvedToolingCommandStepLeaf } from "../tooling/step-runner.ts";
import { eventStepFile, eventStepLabel } from "./event-step-identity.ts";

export const MAX_EVENT_INVOCATION_DEPTH = 16;

interface ActiveEventFrame {
  readonly app: AppId;
  readonly event: LandofileEventName;
  readonly file: string;
  readonly command?: string;
  readonly index?: number;
}

const ActiveEventFrames = Context.Reference<ReadonlyArray<ActiveEventFrame>>(
  "@lando/engine/ActiveEventFrames",
  {
    defaultValue: (): ReadonlyArray<ActiveEventFrame> => [],
  },
);

// Inherited through the canonical executor's lifecycle, not passed as authored command input.
export const EventInvocationSignal = Context.Reference<AbortSignal | undefined>(
  "@lando/engine/EventInvocationSignal",
  { defaultValue: () => undefined },
);

/** Events whose steps are running on this fiber, outermost first, including through nested commands. */
export const activeEventNames: Effect.Effect<ReadonlyArray<LandofileEventName>> = Effect.map(
  Effect.service(ActiveEventFrames),
  (frames) => frames.map((frame) => frame.event),
);

export const activeEventStep = Effect.map(ActiveEventFrames, (frames) => frames.at(-1));

const eventChain = (active: ReadonlyArray<ActiveEventFrame>, event: LandofileEventName): string[] => [
  ...active.flatMap((entry) => (entry.command === undefined ? [entry.event] : [entry.event, entry.command])),
  event,
];

const reentryError = (
  active: ReadonlyArray<ActiveEventFrame>,
  event: LandofileEventName,
  file: string,
): LandofileEventLifecycleReentryError => {
  const command = active.at(-1)?.command ?? event;
  return new LandofileEventLifecycleReentryError({
    message: `Command ${command} reentered event ${event} in ${file}.`,
    event,
    command,
    chain: eventChain(active, event),
    remediation: REENTRY_REMEDIATION,
  });
};

export const withinEventInvocation = Effect.fnUntraced(function* <A, E, R>(
  frame: ActiveEventFrame,
  work: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | LandofileEventInvocationDepthError | LandofileEventLifecycleReentryError, R> {
  const active = yield* ActiveEventFrames;
  const depth = active.length + 1;
  if (depth > MAX_EVENT_INVOCATION_DEPTH) {
    return yield* Effect.fail(
      new LandofileEventInvocationDepthError({
        message: `Event ${frame.event} in ${frame.file} exceeded the invocation depth limit.`,
        event: frame.event,
        chain: eventChain(active, frame.event),
        depth,
        limit: MAX_EVENT_INVOCATION_DEPTH,
        remediation: `Reduce nested event commands to at most MAX_EVENT_INVOCATION_DEPTH (${MAX_EVENT_INVOCATION_DEPTH}) active events.`,
      }),
    );
  }
  if (active.some((entry) => entry.app === frame.app && entry.event === frame.event)) {
    return yield* Effect.fail(reentryError(active, frame.event, frame.file));
  }
  return yield* work.pipe(Effect.provideService(ActiveEventFrames, [...active, frame]));
});

/** Names the event step a nested command crashed in. The innermost step wins. */
const locateCrash = <E>(
  cause: Cause.Cause<E>,
  leaf: ResolvedToolingCommandStepLeaf,
  event: LandofileEventName | undefined,
): Cause.Cause<E> => {
  const { kind, failureContext } = failureOutcomeFromCause(cause);
  if (event === undefined || kind !== "defect" || failureContext?.eventStep !== undefined) return cause;
  return annotateFailureContext(cause, {
    eventStep: eventStepLabel(event, leaf.source, leaf.authoredIndex),
    eventCommand: leaf.command,
  });
};

export const runCanonicalCommand = Effect.fnUntraced(function* (
  plan: AppPlan,
  leaf: ResolvedToolingCommandStepLeaf,
  redactionTokens: ReadonlyArray<string>,
  signal?: AbortSignal,
) {
  const executor = yield* Effect.serviceOption(EventCommandExecutor);
  if (Option.isNone(executor)) {
    return yield* Effect.fail(
      new ToolingCompileError({
        message: `Canonical command event step ${leaf.command} is unavailable in this runtime.`,
        tool: leaf.command,
        remediation: "Use the app bootstrap layer that provides canonical command invocation.",
      }),
    );
  }
  const active = yield* ActiveEventFrames;
  const invokingFrames = active.map((frame, index) =>
    index === active.length - 1
      ? {
          ...frame,
          command: leaf.command,
          index: leaf.authoredIndex,
          file: eventStepFile(leaf.source, plan.metadata.source),
        }
      : frame,
  );
  // Refuse before the command starts: a restart that reaches the active event has already stopped the app.
  const reentered = reenteredEvent(
    {
      command: leaf.command,
      flags: leaf.flags,
      tasks: effectiveToolingForPlan(plan),
    },
    active.flatMap((frame) => (frame.app === plan.id ? [frame.event] : [])),
  );
  if (reentered !== undefined && !executor.value.isPreview?.(leaf.command, leaf.flags))
    return yield* Effect.fail(
      reentryError(invokingFrames, reentered, eventStepFile(leaf.source, plan.metadata.source)),
    );
  if (signal?.aborted) return yield* Effect.interrupt;
  const result = yield* executor.value
    .run({
      command: leaf.command,
      flags: leaf.flags,
      args: leaf.args,
      argv: leaf.raw,
      cwd: scratchProjectRoot(plan),
      silent: leaf.silent,
      plan,
      redactionTokens,
    })
    .pipe(
      Effect.provideService(ActiveEventFrames, invokingFrames),
      Effect.provideService(EventInvocationSignal, signal),
      Effect.catchCause((cause) => Effect.failCause(locateCrash(cause, leaf, active.at(-1)?.event))),
    );
  return { ...result, tool: leaf.command, service: ":lando" };
});
