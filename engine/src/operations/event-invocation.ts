import {
  LandofileEventInvocationDepthError,
  LandofileEventLifecycleReentryError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import type { AppId, AppPlan, LandofileEventName } from "@lando/sdk/schema";
import { Context, Effect, Option } from "effect";
import { REENTRY_REMEDIATION } from "../commands/event-command-policy.ts";
import { EventCommandExecutor } from "../services/event-command-executor.ts";
import type { ResolvedToolingCommandStepLeaf } from "../tooling/step-runner.ts";
import { eventStepFile } from "./event-step-identity.ts";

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

export const withinEventInvocation = Effect.fnUntraced(function* <A, E, R>(
  frame: ActiveEventFrame,
  work: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | LandofileEventInvocationDepthError | LandofileEventLifecycleReentryError, R> {
  const active = yield* ActiveEventFrames;
  const chain = [
    ...active.flatMap((entry) =>
      entry.command === undefined ? [entry.event] : [entry.event, entry.command],
    ),
    frame.event,
  ];
  const depth = active.length + 1;
  if (depth > MAX_EVENT_INVOCATION_DEPTH) {
    return yield* Effect.fail(
      new LandofileEventInvocationDepthError({
        message: `Event ${frame.event} in ${frame.file} exceeded the invocation depth limit.`,
        event: frame.event,
        chain,
        depth,
        limit: MAX_EVENT_INVOCATION_DEPTH,
        remediation: `Reduce nested event commands to at most MAX_EVENT_INVOCATION_DEPTH (${MAX_EVENT_INVOCATION_DEPTH}) active events.`,
      }),
    );
  }
  if (active.some((entry) => entry.app === frame.app && entry.event === frame.event)) {
    const command = active.at(-1)?.command ?? frame.event;
    return yield* Effect.fail(
      new LandofileEventLifecycleReentryError({
        message: `Command ${command} reentered event ${frame.event} in ${frame.file}.`,
        event: frame.event,
        command,
        chain,
        remediation: REENTRY_REMEDIATION,
      }),
    );
  }
  return yield* work.pipe(Effect.provideService(ActiveEventFrames, [...active, frame]));
});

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
  if (signal?.aborted) return yield* Effect.interrupt;
  const result = yield* executor.value
    .run({
      command: leaf.command,
      flags: leaf.flags,
      args: leaf.args,
      argv: leaf.raw,
      cwd: String(plan.root),
      silent: leaf.silent,
      plan,
      redactionTokens,
    })
    .pipe(
      Effect.provideService(ActiveEventFrames, invokingFrames),
      Effect.provideService(EventInvocationSignal, signal),
    );
  return { ...result, tool: leaf.command, service: ":lando" };
});
