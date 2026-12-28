/**
 * The in-scope half of a command run.
 *
 * Builds the command's runtime, runs the command through its lifecycle with
 * the route's event consumer and live sink, captures the run's deprecation uses
 * and the command's own human render, then closes the runtime and settles the
 * run with that teardown. Nothing here writes the terminal document.
 */

import { resolveRouterDefaultDomain } from "@lando/engine/config/router-default-domain";
import { withFreshProviderSelectionScope } from "@lando/engine/providers/selection-cache";
import type { CommandWarningsShape } from "@lando/engine/services/command-warnings";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { GlobalConfigSnapshot } from "@lando/engine/services/config";
import { EventCommitObserver, EventPublicationObserver } from "@lando/engine/services/event-service";
import type { RedactionService } from "@lando/redaction/service";
import type { RendererIO } from "@lando/renderer/io";
import * as RendererOutput from "@lando/renderer/output";
import {
  type CompletedCommandResult,
  mergeFailure,
  resolveCommandCompletion,
} from "@lando/sdk/command-result";
import type { RendererContribution } from "@lando/sdk/renderer";
import type { DeprecationUse } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { type LandoEvent, type Renderer, StreamFrameSink } from "@lando/sdk/services";
import { Cause, Clock, Effect, Exit, Layer, Option, Scope, Tracer } from "effect";
import { ChildOutput, type ChildOutputPolicy } from "./child-output.ts";
import { withCommandInUse } from "./command-in-use";
import { commandInterruptionExitCode } from "./command-interruption";
import {
  type CliInvocationSnapshot,
  runCommandLifecycle,
  withCommandEventService,
} from "./command-lifecycle";
import { finishCommandProgress } from "./command-progress";
import { DEFAULT_RESULT_FORMAT } from "./format-flags";
import { interruptOnAbort } from "./interrupt-on-abort";
import type { OutputRouting } from "./output-routing";
import { PromptDelivery, makePromptDelivery } from "./prompt-delivery";
import type { RunWithRendererHandlingOptions } from "./renderer-boundary";
import { collectInvocationDeprecations, renderDeprecationDiagnostics } from "./renderer-deprecations";
import { withEventConsumer } from "./renderer-event-consumer";
import type { RendererMode } from "./renderer-selection";
import { withRunOutputOwner } from "./run-output";
import type { RunOutputRoute } from "./run-output-machine";
import type { TerminalWrite } from "./terminal-document";

/**
 * Parents spans under a command stage without `Effect.withParentSpan`, which
 * would add the stage to rendered failure stacks.
 */
export const withStageParent = <A, E, R>(effect: Effect.Effect<A, E, R>, span: Tracer.Span) =>
  Effect.provideService(effect, Tracer.ParentSpan, span);

/** One `CommandLifecycle.<name>` span, started on first use. */
export interface CommandStage {
  readonly start: Effect.Effect<Tracer.Span>;
  readonly end: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;
}

/** Ends a lifecycle stage span. Render may be revised after a formatter failure; other stages keep the first exit. */
export const makeStage = (name: "init" | "run" | "render", revisable = false): CommandStage => {
  let span: Tracer.Span | undefined;
  let ended = false;
  const start = Effect.suspend(() =>
    span === undefined
      ? Effect.map(Effect.makeSpan(`CommandLifecycle.${name}`), (made) => {
          span = made;
          return made;
        })
      : Effect.succeed(span),
  );
  const end = (exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      if (span === undefined || (ended && !revisable)) return Effect.void;
      ended = true;
      const current = span;
      return Effect.map(Clock.currentTimeNanos, (now) => current.end(now, exit));
    });
  return { start, end };
};

/** What a command's own human render wrote, in order, captured in scope and written with the terminal document. */
export type RenderedOutput = ReadonlyArray<TerminalWrite>;

/** What the command run produced inside its runtime scope, before teardown. */
export type CommandRun<A> =
  | { readonly _tag: "silent"; readonly reason: "broken-pipe" | "interruption" }
  | {
      readonly _tag: "completed";
      readonly completed: CompletedCommandResult<A>;
      readonly deprecations: ReadonlyArray<DeprecationUse>;
      readonly routerDefaultDomain?: string;
      readonly rendered?: RenderedOutput;
    }
  | {
      readonly _tag: "failed";
      readonly cause: Cause.Cause<unknown>;
      readonly deprecations: ReadonlyArray<DeprecationUse>;
    };

/** A completed result a teardown failure turned into a failure, kept for the report. */
export interface RetainedResult<A> {
  readonly value: A;
  readonly exitCode?: number;
  readonly rendered?: RenderedOutput;
}

/** The single outcome the boundary reports. */
export type SettledCommand<A> =
  | { readonly _tag: "silent" }
  | Extract<CommandRun<A>, { readonly _tag: "completed" }>
  | {
      readonly _tag: "failed";
      readonly cause: Cause.Cause<unknown>;
      readonly deprecations: ReadonlyArray<DeprecationUse>;
      readonly retained?: RetainedResult<A>;
    };

const completedCause = <A>(completed: CompletedCommandResult<A>): Cause.Cause<unknown> | undefined => {
  switch (completed._tag) {
    case "success":
      return undefined;
    case "failure":
      return Cause.fail(completed.error);
    default:
      return completed satisfies never;
  }
};

/**
 * A teardown failure is the primary error of a run that succeeded, and a
 * `cleanup` additional error of a run that failed; it never changes the run's
 * own exit status.
 */
export const settleCommandRun = <A>(
  run: Exit.Exit<CommandRun<A>, unknown>,
  teardown: Exit.Exit<void, unknown>,
): SettledCommand<A> => {
  const teardownCause = Exit.isFailure(teardown) ? teardown.cause : undefined;
  if (Exit.isFailure(run)) {
    return {
      _tag: "failed",
      cause: teardownCause === undefined ? run.cause : mergeFailure(run.cause, teardownCause, "cleanup"),
      deprecations: [],
    };
  }
  const outcome = run.value;
  if (teardownCause === undefined) return outcome._tag === "silent" ? { _tag: "silent" } : outcome;
  switch (outcome._tag) {
    case "silent":
      return outcome.reason === "broken-pipe"
        ? { _tag: "silent" }
        : { _tag: "failed", cause: teardownCause, deprecations: [] };
    case "failed":
      return { ...outcome, cause: mergeFailure(outcome.cause, teardownCause, "cleanup") };
    case "completed": {
      const { completed, rendered } = outcome;
      const commandCause = completedCause(completed);
      return {
        _tag: "failed",
        cause:
          commandCause === undefined ? teardownCause : mergeFailure(commandCause, teardownCause, "cleanup"),
        deprecations: outcome.deprecations,
        retained: {
          value: completed.value,
          ...(commandCause === undefined ? {} : { exitCode: completed.exitCode }),
          ...(rendered === undefined ? {} : { rendered }),
        },
      };
    }
    default:
      return outcome satisfies never;
  }
};

const capturedWrites = () => {
  const writes: Array<Extract<TerminalWrite, { readonly channel: "stdout" | "stderr" }>> = [];
  const writer = (channel: "stdout" | "stderr") => (chunk: string | Uint8Array) => {
    if (chunk.length > 0)
      writes.push({ channel, text: typeof chunk === "string" ? chunk : new Uint8Array(chunk) });
  };
  return { stdout: writer("stdout"), stderr: writer("stderr"), writes: (): RenderedOutput => writes };
};

const captureRender = Effect.fnUntraced(function* <E, R>(
  render: Effect.Effect<void, E, R>,
  rendererMode: RendererMode,
  landoRenderer: RendererContribution,
  io: RendererIO,
) {
  const captured = capturedWrites();
  const capture: RendererIO = { ...io, writeStdout: captured.stdout, writeStderr: captured.stderr };
  yield* Effect.provide(render, RendererOutput.layerServiceForMode(rendererMode, landoRenderer, capture));
  return captured.writes();
});

/** Where one run's output goes, resolved once per run. */
export interface RunOutput {
  readonly routing: OutputRouting;
  /** The invocation's own IO. */
  readonly realIO: RendererIO;
  /** What renderers write to: `realIO`, with machine stdout moved to stderr for a payload command. */
  readonly io: RendererIO;
  readonly machineStdout: boolean;
  /** The command writes its payload to stdout itself; machine output moves to stderr. */
  readonly payloadStdout: boolean;
  /** Child process bytes reach the terminal: a human result under a human renderer. */
  readonly humanChildOutput: boolean;
}

export interface CommandScope<A, R, RE> {
  readonly options: RunWithRendererHandlingOptions<A, R, RE>;
  readonly command: string;
  readonly invocation: CliInvocationSnapshot | undefined;
  readonly output: RunOutput;
  readonly commandLayer: Layer.Layer<R, RE>;
  readonly childOutput: ChildOutputPolicy;
  readonly commandWarnings: CommandWarningsShape;
  /** How many admitted warnings the consumers drained; the boundary appends the rest. */
  readonly warningsCoverage: { value: number };
  readonly landoRenderer: RendererContribution;
  readonly stages: { readonly init: CommandStage; readonly render: CommandStage };
  readonly brokenPipe: () => boolean;
  /** The invocation's redactor for frames and replayed warnings. */
  readonly redactor: Effect.Effect<Redactor, never, RedactionService>;
  readonly encodeEventFrame: (event: LandoEvent, redactor: Redactor) => Effect.Effect<string>;
  readonly errorExitCode: (error: unknown) => number;
  /** The command's own exit, recorded for tracing before the run concludes. */
  readonly onCommandExit: (exit: Exit.Exit<unknown, unknown>) => void;
}

/** Runs the command in its runtime scope, closes that scope, and settles the run with the teardown. */
export const runCommandInScope = <A, E, R, RE>(
  effect: Effect.Effect<A, E, R>,
  scope: CommandScope<A, R, RE>,
  initSpan: Tracer.Span,
) => {
  const { options, command, invocation, output, commandWarnings, warningsCoverage, stages } = scope;
  const { routing, machineStdout } = output;
  const gate = makePromptDelivery();
  const sharesTerminal =
    output.payloadStdout || (output.realIO.isTTY === true && output.realIO.stdoutIsTTY === true);
  const gateLiveOutput = routing.stdout === "human" || sharesTerminal;
  const commandEffect = interruptOnAbort(effect, options.signal).pipe(
    Effect.provideService(ChildOutput, scope.childOutput),
    Effect.withErrorReporting({ defectsOnly: true }),
  );
  let finishStream: Effect.Effect<void> = Effect.void;
  const concludeRun = Effect.fnUntraced(function* (
    commandExit: Exit.Exit<CompletedCommandResult<A>, unknown>,
  ): Effect.fn.Return<CommandRun<A>, unknown, R | Renderer | RedactionService> {
    if (Exit.isFailure(commandExit) && Cause.hasInterruptsOnly(commandExit.cause)) {
      if (scope.brokenPipe()) return { _tag: "silent", reason: "broken-pipe" };
      if (options.suppressInterruptionDiagnostics === true) return { _tag: "silent", reason: "interruption" };
    }
    const deprecations = yield* collectInvocationDeprecations;
    if (options.suppressDeprecationDiagnostics !== true) {
      yield* renderDeprecationDiagnostics(deprecations, options.deprecationWarnings ?? true);
    }
    if (Exit.isFailure(commandExit)) return { _tag: "failed", cause: commandExit.cause, deprecations };
    const completed = commandExit.value;
    if (machineStdout && options.documentOutput !== true)
      return { _tag: "completed", completed, deprecations };
    const rendered =
      !machineStdout && options.renderEffect !== undefined
        ? yield* captureRender(
            options.renderEffect(completed),
            options.rendererMode,
            scope.landoRenderer,
            output.io,
          )
        : undefined;
    const routerDefaultDomain = yield* resolveRouterDefaultDomain;
    return {
      _tag: "completed",
      completed,
      deprecations,
      ...(routerDefaultDomain === undefined ? {} : { routerDefaultDomain }),
      ...(rendered === undefined ? {} : { rendered }),
    };
  });
  const executeCommand = Effect.fnUntraced(function* (
    finishFrames: Effect.Effect<void>,
    live?: Effect.Success<ReturnType<typeof RendererOutput.makeStreamFrameSink>>,
  ) {
    // A frame stream without a live sink carries run output in its result frame's envelope.
    const route: RunOutputRoute =
      routing.stdout === "frames" && live !== undefined
        ? { kind: "frames", sinks: live.runOutput }
        : routing.stdout === "envelope" || routing.stdout === "frames"
          ? {
              kind: "envelope",
              collect: scope.childOutput.collect,
              markTruncated: scope.childOutput.markTruncated,
            }
          : { kind: routing.stdout };
    const run = Effect.useSpan("CommandLifecycle.run", (span) =>
      withStageParent(
        withRunOutputOwner(commandEffect, route, gateLiveOutput ? live : undefined).pipe(
          Effect.ensuring(Effect.suspend(() => finishStream)),
        ),
        span,
      ),
    );
    if (invocation === undefined) yield* stages.init.end(Exit.void);
    const commandExit =
      invocation === undefined
        ? yield* Effect.exit(
            withFreshProviderSelectionScope(run).pipe(
              Effect.map((value) => resolveCommandCompletion(command, value, options.completion)),
            ),
          )
        : yield* runCommandLifecycle(run, {
            invocation,
            onInitialized: stages.init.end(Exit.void),
            ...(options.completion === undefined ? {} : { completion: options.completion }),
            failureExitCode: scope.errorExitCode,
            interruptionExitCode: () =>
              options.suppressInterruptionDiagnostics === true
                ? 0
                : commandInterruptionExitCode(options.signal),
          });
    yield* finishFrames;
    yield* finishCommandProgress();
    scope.onCommandExit(commandExit);
    const renderSpan = yield* stages.render.start;
    return yield* withStageParent(concludeRun(commandExit), renderSpan);
  });
  const flushConfigWarnings = Effect.gen(function* () {
    const snapshot = yield* Effect.serviceOption(GlobalConfigSnapshot);
    if (Option.isNone(snapshot)) return;
    yield* publishCommandWarnings(yield* snapshot.value.takeWarnings);
  });
  const executeWithLiveSink = (finishFrames: Effect.Effect<void>) =>
    Effect.andThen(
      flushConfigWarnings,
      routing.sink === "live"
        ? Effect.gen(function* () {
            const owner = yield* RendererOutput.makeStreamFrameSink(
              routing.stdout === "frames" ? "json" : (options.resultFormat ?? DEFAULT_RESULT_FORMAT),
              gateLiveOutput ? gate.deliver : undefined,
            );
            finishStream = owner.finish();
            return yield* executeCommand(finishFrames, owner).pipe(
              Effect.provideService(StreamFrameSink, owner.sink),
            );
          })
        : routing.sink === "discard"
          ? executeCommand(finishFrames).pipe(
              Effect.provideService(StreamFrameSink, { emit: () => Effect.void }),
            )
          : executeCommand(finishFrames),
    );
  let observeProgress: ((event: LandoEvent) => void) | undefined;
  const executeWithEventConsumer = withEventConsumer(executeWithLiveSink, {
    warningsCoverage,
    routing,
    rendererMode: options.rendererMode,
    io: output.io,
    landoRenderer: scope.landoRenderer,
    signal: options.signal,
    commandWarnings,
    observeProgressWith: (observe) => {
      observeProgress = observe;
    },
    redactor: scope.redactor,
    encodeEventFrame: scope.encodeEventFrame,
    deliverFrame: sharesTerminal ? gate.deliver : (body) => body,
  });
  const observeScenarioEvent = options.context?.observeEvent;
  const runInScope = (runtimeScope: Scope.Scope) =>
    Effect.gen(function* () {
      const runtimeContext = yield* interruptOnAbort(
        Layer.buildWithMemoMap(
          Layer.provide(scope.commandLayer, Layer.succeed(Tracer.ParentSpan, initSpan)),
          yield* Layer.makeMemoMap,
          runtimeScope,
        ),
        options.signal,
      );
      return yield* withCommandEventService(executeWithEventConsumer).pipe(Effect.provide(runtimeContext));
    }).pipe(
      Effect.provideService(EventCommitObserver, (event) => observeProgress?.(event)),
      Effect.provideService(PromptDelivery, gate),
      Effect.provideService(EventPublicationObserver, (event) =>
        observeScenarioEvent === undefined ? Effect.void : Effect.sync(() => observeScenarioEvent(event)),
      ),
      Effect.withErrorReporting({ defectsOnly: true }),
    );
  const runAndClose = Effect.gen(function* () {
    const runtimeScope = yield* Scope.make("sequential");
    const { runExit, teardownExit } = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const runExit = yield* Effect.exit(restore(runInScope(runtimeScope)));
        const teardownExit = yield* Effect.exit(Scope.close(runtimeScope, runExit));
        return { runExit, teardownExit };
      }),
    );
    yield* stages.init.end(runExit);
    return settleCommandRun(runExit, teardownExit) satisfies SettledCommand<A>;
  });
  // Bootstrap and its finalizers may touch the data root too. Lifecycle calls
  // made inside it inherit this hold rather than opening a second handle.
  return invocation === undefined ? runAndClose : withCommandInUse(invocation, runAndClose, options.context);
};
