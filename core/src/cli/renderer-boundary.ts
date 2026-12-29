/**
 * The CLI command boundary: runs one command and writes exactly one terminal
 * document with one exit status.
 *
 * `runWithRendererHandling` creates the run's single terminal committer, runs
 * the command in its runtime scope (`renderer-command-runner.ts`), plans the
 * settled run's document (`renderer-terminal-plan.ts`), and commits it. A
 * failure outside that path is planned by `planTerminalFailure` and committed
 * through the same committer, which writes nothing once a document was handed
 * to it.
 */

import {
  CommandWarnings,
  type CommandWarningsLedger,
  makeCommandWarnings,
} from "@lando/engine/services/command-warnings";
import { EventRedactionTokens, projectRetainedEvent } from "@lando/engine/services/event-service";
import { RedactionService, makeRedactionOwner } from "@lando/redaction/service";
import {
  type RendererIO,
  createStdioRendererIO,
  isStdioRendererIO,
  onStdioBrokenPipe,
  withStdioTerminalNewlines,
} from "@lando/renderer/io";
import * as RendererOutput from "@lando/renderer/output";
import { writeDiagnosticLine } from "@lando/renderer/output";
import { layerPlainService, makePlainRenderer } from "@lando/renderer/runtime";
import type { CompletedCommandResult, ProjectedFailure } from "@lando/sdk/command-result";
import { renderJsonLine, renderVerboseLine, warningNoticeText } from "@lando/sdk/renderer";
import type { CommandCompletion, StreamFrameSchema } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { EventService, LandoEvent, Renderer } from "@lando/sdk/services";
import { Cause, Effect, ErrorReporter, Exit, Layer, References, Schema, Tracer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { makeChildOutputPolicy } from "./child-output.ts";
import { withInvocationColor } from "./color-selection";
import { type CliInvocationSnapshot, newInvocationId } from "./command-lifecycle";
import { CommandPayloadStdout, machineOutputOnStderr } from "./command-payload-stdout";
import { type CommandTraceCapture, formatCommandTrace } from "./command-tracer";
import { withCommandTracing } from "./command-tracing";
import { valueFileDebug } from "./commands/config-value-file";
import type { RenderedResult } from "./diagnostic-report";
import { DEFAULT_RESULT_FORMAT, type ResultFormat } from "./format-flags";
import { withInvocationServices } from "./invocation-services";
import { resolveOutputRouting } from "./output-routing";
import { type RunOutput, makeStage, runCommandInScope, withStageParent } from "./renderer-command-runner";
import {
  type NdjsonReport,
  type StreamOutputFrame,
  machineTerminalFor,
  makeMachineResultEmitters,
} from "./renderer-machine-output";
import type { RendererMode, TraceSelection } from "./renderer-selection";
import { commandErrorExitCode, makeTerminalPlanners } from "./renderer-terminal-plan";
import { ResultTerminal } from "./result-terminal";
import { type TerminalCommitter, type TerminalWrite, makeTerminalCommitter } from "./terminal-document";
import { planTerminalFailure, recordCliDefect } from "./terminal-failure";
import type { RenderContext } from "./ui-render";

export {
  type RenderContext,
  type UiDocumentResult,
  contextAllowsHyperlinks,
  isDecoratedContext,
  renderDocumentOrText,
  renderUiResult,
  uiDocumentResult,
} from "./ui-render";

type WarningWrite =
  | { readonly channel: "stderr"; readonly text: string }
  | { readonly channel: "warning"; readonly text: string };

const warningWrite = (
  mode: RendererMode,
  event: LandoEvent,
  redactor: Redactor,
): WarningWrite | undefined => {
  switch (mode) {
    case "json": {
      const line = renderJsonLine(projectRetainedEvent(redactor, event));
      return line === null ? undefined : { channel: "stderr", text: `${line}\n` };
    }
    case "verbose":
      return { channel: "stderr", text: `${renderVerboseLine(projectRetainedEvent(redactor, event))}\n` };
    case "lando":
    case "plain": {
      const text = warningNoticeText(projectRetainedEvent(redactor, event));
      return text === undefined ? undefined : { channel: "warning", text };
    }
    default:
      return mode satisfies never;
  }
};

const warningSuffixWrites = (
  mode: RendererMode,
  ledger: CommandWarningsLedger,
  covered: number,
  redactor: Redactor,
): ReadonlyArray<TerminalWrite> => {
  const omission = ledger.omissionEvent();
  const events = ledger.eventsBetween(covered, ledger.count());
  return (omission === undefined ? events : [...events, omission]).flatMap((event) => {
    const write = warningWrite(mode, event, redactor);
    return write === undefined ? [] : [write];
  });
};

export { resolveCliDeprecationWarnings } from "./renderer-deprecations";
export type { StreamOutputFrame } from "./renderer-machine-output";
export { resolveCliRendererMode } from "./renderer-selection";

export interface RunWithRendererHandlingOptions<A, R, RE> {
  readonly runtime: Layer.Layer<Exclude<R, EventService | Renderer>, RE>;
  readonly rendererMode: RendererMode;
  readonly resultFormat?: ResultFormat;
  readonly command?: string;
  readonly invocation?: CliInvocationSnapshot;
  readonly resultSchema?: Schema.Codec<unknown, unknown>;
  readonly streaming?: StreamFrameSchema;
  readonly streamingMode?: "live";
  readonly streamFrames?: (value: A) => ReadonlyArray<StreamOutputFrame>;
  /** A report command's own `--format=ndjson` frames. */
  readonly ndjsonReport?: NdjsonReport<NoInfer<A>>;
  readonly redactionTokens?: (value: A) => ReadonlyArray<string>;
  readonly projectResultKeys?: readonly string[];
  readonly jqExpression?: string;
  /** Resolved `LandoCommandSpec.documentOutput` match for this invocation. */
  readonly documentOutput?: boolean;
  readonly payloadStdout?: boolean;
  readonly io?: RendererIO;
  readonly context?: CliInvocationContext;
  readonly deprecationWarnings?: boolean;
  readonly suppressDeprecationDiagnostics?: boolean;
  readonly suppressInterruptionDiagnostics?: boolean;
  /**
   * The command runs the user's own process: a host SIGINT that interrupted it
   * prints only a fresh line in human output. Machine output, events, warnings,
   * and cleanup failures are unaffected.
   */
  readonly quietInterruption?: boolean;
  readonly signal?: AbortSignal;
  readonly render?: (value: A, ctx: RenderContext) => RenderedResult;
  /** A human render that writes through the `Renderer`; its output is captured into the terminal document. */
  readonly renderEffect?: (completed: CompletedCommandResult<A>) => Effect.Effect<void, unknown, R>;
  readonly completion?: (value: A) => CommandCompletion;
  readonly failureExitCode?: (error: unknown) => number | undefined;
  readonly formatError: (failure: ProjectedFailure, redactor: Redactor) => string;
  /**
   * The formatter already redacts every field it prints with the supplied
   * redactor. The boundary must then not scan the assembled report as free
   * text: the secret-assignment scanner would mask a diagnostic label such as
   * `commandToken` and hide the remediation the report exists to carry.
   */
  readonly formatErrorAlreadyRedacted?: boolean;
  readonly setExitCode?: (code: number) => void;
  /**
   * Records the command's spans with this tracer. Without one, the CLI keeps
   * `References.TracerEnabled` false and records nothing.
   */
  readonly tracer?: Tracer.Tracer;
  readonly trace?: TraceSelection;
  readonly traceCapture?: CommandTraceCapture;
  readonly traceDisplay?: boolean;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly extraRedactionTokens?: ReadonlyArray<string>;
}

const EmptyCommandResultSchema = Schema.Struct({});

/**
 * A broken stdio pipe interrupts the run: the reader is gone, so nothing more
 * is written and the process broken-pipe policy owns the exit status (141).
 */
const watchBrokenPipe = () => {
  let broken = false;
  const interruptOnBreak = Effect.callback<never>((resume) => {
    const unsubscribe = onStdioBrokenPipe(() => {
      broken = true;
      unsubscribe();
      resume(Effect.interrupt);
    });
    return Effect.sync(unsubscribe);
  });
  return { broken: () => broken, interruptOnBreak };
};

/** What one `runWithRendererHandling` call shares across its tracing pass and its fallbacks. */
interface BoundaryRun {
  readonly redaction: RedactionService["Service"];
  readonly output: RunOutput;
  readonly committer: TerminalCommitter;
  readonly pipe: ReturnType<typeof watchBrokenPipe>;
}

const resolveRunOutput = <A, R, RE>(
  options: RunWithRendererHandlingOptions<A, R, RE>,
  hostEnv: Readonly<Record<string, string | undefined>>,
): RunOutput => {
  const routing = resolveOutputRouting(
    {
      rendererMode: options.rendererMode,
      format: options.resultFormat ?? DEFAULT_RESULT_FORMAT,
      frames: options.streaming !== undefined,
      live: options.streamingMode === "live",
      report: options.ndjsonReport !== undefined,
    },
    options,
  );
  const machineStdout = routing.stdout !== "human";
  const payloadStdout = options.payloadStdout === true && machineStdout;
  const humanChildOutput = !machineStdout && options.rendererMode !== "json";
  const realIO = withStdioTerminalNewlines(
    withInvocationColor(
      options.io ?? createStdioRendererIO(undefined, undefined, undefined, { env: hostEnv }),
    ),
    humanChildOutput,
  );
  const io = payloadStdout ? machineOutputOnStderr(realIO) : realIO;
  return { routing, realIO, io, machineStdout, payloadStdout, humanChildOutput };
};

/**
 * Commits the failure document for a failure outside the run's own planning,
 * unless the run already handed a document to the committer.
 */
const commitFallback = <A, R, RE>(
  cause: Cause.Cause<unknown>,
  options: RunWithRendererHandlingOptions<A, R, RE>,
  run: BoundaryRun,
  redactor: Redactor,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* recordCliDefect(cause, redactor, run.output.io);
      if (run.committer.attempted()) return;
      yield* run.committer.commit(
        yield* planTerminalFailure(cause, { ...options, io: run.output.io }, redactor),
      );
    }).pipe(Effect.provide(layerPlainService(run.output.io))),
  );

export const runWithRendererHandling = async <A, E, R, RE>(
  effect: Effect.Effect<A, E, R>,
  options: RunWithRendererHandlingOptions<A, R, RE>,
): Promise<void> => {
  const owner = makeRedactionOwner();
  const hostEnv = { ...(options.hostEnv ?? options.context?.env ?? process.env) };
  const handlingOptions = {
    ...options,
    hostEnv,
    ...(options.context === undefined
      ? {}
      : {
          io: options.io ?? options.context.io,
          setExitCode: options.setExitCode ?? options.context.setExitCode,
        }),
  };
  try {
    const output = resolveRunOutput(handlingOptions, hostEnv);
    if (
      handlingOptions.extraRedactionTokens !== undefined &&
      handlingOptions.extraRedactionTokens.length > 0
    ) {
      await Effect.runPromise(owner.service.registerValues(handlingOptions.extraRedactionTokens));
    }
    const redactor = await Effect.runPromise(owner.service.forProfile("secrets", { hostEnv }));
    const pipe = watchBrokenPipe();
    const committer = makeTerminalCommitter({
      signal: handlingOptions.signal,
      setExitCode: handlingOptions.setExitCode,
      brokenPipe: pipe.broken,
      recordDefect: (cause) => recordCliDefect(cause, redactor, output.io),
    });
    const run: BoundaryRun = { redaction: owner.service, output, committer, pipe };
    try {
      await runInvocation(effect, handlingOptions, run);
    } catch (cause) {
      await commitFallback(Cause.isCause(cause) ? cause : Cause.die(cause), handlingOptions, run, redactor);
    }
  } finally {
    owner.dispose();
  }
};

const runInvocation = async <A, E, R, RE>(
  effect: Effect.Effect<A, E, R>,
  options: RunWithRendererHandlingOptions<A, R, RE>,
  run: BoundaryRun,
): Promise<void> => {
  const selection = options.trace;
  if (options.tracer === undefined && selection?.enabled === true) {
    return withCommandTracing(
      selection,
      (capture, redactionTokens) =>
        runInvocation(
          effect,
          {
            ...options,
            tracer: capture.tracer,
            traceCapture: capture,
            traceDisplay: selection.display,
            hostEnv: selection.env,
            extraRedactionTokens: redactionTokens,
          },
          run,
        ),
      options.invocation?.flags,
      run.redaction,
      options.extraRedactionTokens,
    );
  }
  const { landoRenderer } = await import("./renderer/bundled-renderers");
  const { output, redaction, committer } = run;
  const { routing, io, realIO, machineStdout } = output;
  const hostEnv = options.hostEnv ?? process.env;
  const extraTokens = options.extraRedactionTokens ?? [];
  const redactionLayer = Layer.succeed(RedactionService, redaction);
  const rendererLayer = RendererOutput.layerServiceForMode(options.rendererMode, landoRenderer, io);
  const commandWarnings = makeCommandWarnings({ failureNotices: !machineStdout });
  /** How many admitted warnings the narration consumers drained; teardown appends the rest. */
  const warningsCoverage = { value: 0 };
  const childOutput = makeChildOutputPolicy({
    native: isStdioRendererIO(realIO) && output.humanChildOutput,
    // Children inherit the host stdin unless the invocation supplies its own.
    stdin: isStdioRendererIO(realIO) || realIO.stdin === undefined,
    stream: output.humanChildOutput ? () => RendererOutput.makeStreamFrameSink("text") : undefined,
  });
  const commandLayer = Layer.mergeAll(
    options.runtime.pipe(Layer.provide(redactionLayer)),
    rendererLayer,
    redactionLayer,
    ...(output.payloadStdout
      ? [Layer.succeed(CommandPayloadStdout, makePlainRenderer(realIO).output.stdout)]
      : []),
  ) as Layer.Layer<R, RE>;
  const command = options.command ?? "cli:unknown";
  // Resolve the invocation id once so the root span and lifecycle events agree.
  const invocation =
    options.invocation === undefined
      ? undefined
      : { ...options.invocation, invocationId: options.invocation.invocationId ?? newInvocationId() };
  const stages = { init: makeStage("init"), render: makeStage("render", true) };
  let resultExit: Exit.Exit<unknown, unknown> = Exit.void;
  const setResultExit = (exit: Exit.Exit<unknown, unknown>) => {
    resultExit = exit;
  };
  const capture = options.traceCapture;
  const finishTrace =
    capture === undefined
      ? undefined
      : Effect.gen(function* () {
          yield* stages.render.end(resultExit);
          return yield* capture.finish(resultExit);
        });
  const resultSchema = options.resultSchema ?? EmptyCommandResultSchema;
  const emitters = makeMachineResultEmitters<A>({
    command,
    resultSchema,
    output: childOutput.output,
    commandWarnings,
    hostEnv,
    extraRedactionTokens: extraTokens,
    ...(capture === undefined ? {} : { onRedactor: capture.setRedactor }),
    ...(finishTrace === undefined ? {} : { trace: finishTrace }),
    ...(options.streamFrames === undefined ? {} : { streamFrames: options.streamFrames }),
    ...(options.projectResultKeys === undefined ? {} : { projectResultKeys: options.projectResultKeys }),
    ...(options.jqExpression === undefined ? {} : { jqExpression: options.jqExpression }),
    ...(routing.stdout === "envelope" ? { resultFormat: routing.serialization } : {}),
  });
  const errorExitCode = (error: unknown) => commandErrorExitCode(error, options.failureExitCode);
  const renderContext: RenderContext = {
    mode: options.rendererMode,
    format: options.resultFormat ?? DEFAULT_RESULT_FORMAT,
    columns: io.stdoutColumns,
    isTTY: io.stdoutIsTTY === true,
    colorMode: io.colorMode ?? "auto",
  };
  const { planTerminal } = makeTerminalPlanners<A>({
    redaction,
    io,
    machineTerminal: machineTerminalFor(routing, options.ndjsonReport),
    planMachineDocument: emitters.planMachineDocument,
    liveOutput: routing.sink === "live",
    renderContext,
    resultSchema,
    commandWarnings,
    hostEnv,
    extraTokens,
    rendererMode: options.rendererMode,
    signal: options.signal,
    quietInterruption: options.quietInterruption === true,
    documentOutput: options.documentOutput,
    render: options.render,
    formatError: options.formatError,
    formatErrorAlreadyRedacted: options.formatErrorAlreadyRedacted,
    redactionTokens: options.redactionTokens,
    errorExitCode,
    onRedactor: capture?.setRedactor,
    setResultExit,
  });
  const program = Effect.gen(function* () {
    const initSpan = yield* stages.init.start;
    const settled = yield* runCommandInScope(
      effect,
      {
        options,
        command,
        invocation,
        output,
        commandLayer,
        childOutput,
        commandWarnings,
        warningsCoverage,
        landoRenderer,
        stages,
        brokenPipe: run.pipe.broken,
        redactor: emitters.jsonRedactor(),
        encodeEventFrame: emitters.encodeEventFrame,
        errorExitCode,
        onCommandExit: setResultExit,
      },
      initSpan,
    );
    // TEMPORARY value-file diagnostic (see valueFileDebug in
    // commands/config-value-file.ts): the command and its runtime scope
    // teardown settled; planning/render/commit are what remain.
    valueFileDebug("command-scope-settled", `command=${command} settled=${settled._tag}`);
    const renderSpan = yield* stages.render.start;
    valueFileDebug("render-plan-start", `command=${command}`);
    const document = yield* withStageParent(planTerminal(settled), renderSpan);
    valueFileDebug(
      "render-plan-complete",
      `command=${command} document=${document === undefined ? "no" : "yes"}`,
    );
    if (document !== undefined) {
      // Warnings admitted after narration retired (runtime teardown) follow the result in the
      // run's own format, under the same committer, so each one is still reported exactly once.
      // They are painted with the registry as it is now, not only as it was at publication.
      const suffix =
        routing.stdout === "human" || routing.stdout === "report"
          ? warningSuffixWrites(
              options.rendererMode,
              commandWarnings.ledger,
              warningsCoverage.value,
              yield* redaction.forProfile("secrets", { hostEnv, redactionTokens: extraTokens }),
            )
          : [];
      // TEMPORARY value-file diagnostic (see valueFileDebug).
      valueFileDebug(
        "terminal-commit-start",
        `command=${command} writes=${document.writes.length + suffix.length}`,
      );
      yield* committer.commit({ ...document, writes: [...document.writes, ...suffix] });
      valueFileDebug("terminal-commit-end", `command=${command}`);
    }
  });
  const rootAttributes = {
    "lando.command.id": command,
    ...(invocation === undefined ? {} : { "lando.invocation.id": invocation.invocationId }),
  };
  const tracedProgram = Effect.useSpan(
    `lando ${command}`,
    { root: true, attributes: rootAttributes },
    (span) =>
      withStageParent(
        program.pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              yield* stages.init.end(exit);
              yield* stages.render.end(resultExit);
              if (capture !== undefined) yield* capture.finish(Exit.isFailure(exit) ? exit : resultExit);
            }),
          ),
        ),
        span,
      ),
  );
  // Installed so command defects reach ErrorReporter. Display stays on formatError,
  // which is the bug-report renderer for pre-command failures.
  const reporter = ErrorReporter.make(() => undefined);
  const diagnosedProgram = withInvocationServices(
    Effect.raceFirst(run.pipe.interruptOnBreak, tracedProgram).pipe(
      Effect.provideService(ResultTerminal, {
        isTTY: renderContext.isTTY,
        columns: renderContext.columns,
        colorMode: renderContext.colorMode,
      }),
      // Runtime construction and teardown can publish outside the command body.
      Effect.provideService(CommandWarnings, commandWarnings),
      // Every event this invocation retains, delivers, or replays is projected with the tokens the
      // CLI already knows, so a trace header value is masked in text as well as in JSON.
      Effect.provideService(EventRedactionTokens, extraTokens),
      Effect.withErrorReporting({ defectsOnly: true }),
      Effect.provide(Layer.mergeAll(rendererLayer, redactionLayer, ErrorReporter.layer([reporter]))),
    ),
    { command: options.command, context: options.context, realIO, hostEnv },
  );
  const exit = await Effect.runPromiseExit(
    options.tracer === undefined
      ? diagnosedProgram.pipe(Effect.provideService(References.TracerEnabled, false))
      : diagnosedProgram.pipe(
          Effect.provideService(Tracer.Tracer, options.tracer),
          Effect.provideService(References.TracerEnabled, true),
        ),
  );
  // TEMPORARY value-file diagnostic (see valueFileDebug).
  valueFileDebug("renderer-boundary-exit", `command=${command} outcome=${exit._tag}`);
  if (run.pipe.broken()) return;
  const redactor = await Effect.runPromise(redaction.forProfile("secrets", { hostEnv }));
  if (Exit.isFailure(exit)) await commitFallback(exit.cause, options, run, redactor);
  // The trace summary follows the document: the root span closes only after the document is written.
  if (capture !== undefined && options.traceDisplay === true && !machineStdout) {
    await Effect.runPromise(
      writeDiagnosticLine(redactor.redactString(formatCommandTrace(capture.snapshot()))).pipe(
        Effect.provide(rendererLayer),
      ),
    );
  }
};
