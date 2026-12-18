/**
 * Plans the one terminal document of a settled command run.
 *
 * Planning resolves every redaction, encoding, `--jq`, and formatter outcome
 * and returns a `TerminalDocument` (or nothing for a silent run). It never
 * writes: the run's committer writes the document and sets its status.
 */

import type { CommandWarningsShape } from "@lando/engine/services/command-warnings";
import type { RedactionService } from "@lando/redaction/service";
import type { RendererIO } from "@lando/renderer/io";
import type { ProjectedFailure } from "@lando/sdk/command-result";
import { CommandInputValidationError, JqExpressionError } from "@lando/sdk/errors";
import { streamStyle } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import { Cause, Effect, Exit, type Schema } from "effect";
import {
  commandFailureOutcome,
  commandInterruptionExitCode,
  isHostSigintInterruption,
} from "./command-interruption";
import { commandStdioExitCode } from "./command-stdio";
import { type RenderedResult, dimBugReportDetails } from "./diagnostic-report";
import { failureEvidenceLine } from "./failure-diagnostic";
import { type RenderContext, renderBuiltInHumanResult } from "./human-result-render";
import type { RenderedOutput, SettledCommand } from "./renderer-command-runner";
import type { MachineResultEmitters, MachineTerminal } from "./renderer-machine-output";
import type { RendererMode } from "./renderer-selection";
import {
  type TerminalDocument,
  diagnosticLine,
  interruptionFreshLine,
  resultLine,
  warningMessage,
} from "./terminal-document";
import { recordCliDefect } from "./terminal-failure";

export {
  type RenderContext,
  contextAllowsHyperlinks,
  isDecoratedContext,
  summaryPaintOptions,
} from "./human-result-render";

type FailedCommand<A> = Extract<SettledCommand<A>, { readonly _tag: "failed" }>;
type CompletedCommand<A> = Extract<SettledCommand<A>, { readonly _tag: "completed" }>;

/** The exit status of a typed command failure; the lifecycle `-error` event reports the same code. */
export const commandErrorExitCode = (
  error: unknown,
  failureExitCode: ((error: unknown) => number | undefined) | undefined,
): number =>
  error instanceof JqExpressionError || error instanceof CommandInputValidationError
    ? 2
    : (commandStdioExitCode(error) ?? failureExitCode?.(error) ?? 1);

export interface TerminalPlanDeps<A> {
  readonly redaction: RedactionService["Service"];
  /** The run's output, for the TTY facts of a human failure and the debug channel. */
  readonly io: RendererIO;
  readonly machineTerminal: MachineTerminal<A> | undefined;
  readonly planMachineDocument: MachineResultEmitters<A>["planMachineDocument"];
  /** A live run already delivered its output; its result has nothing more to print. */
  readonly liveOutput: boolean;
  readonly renderContext: RenderContext;
  readonly resultSchema: Schema.Codec<unknown, unknown>;
  readonly commandWarnings: CommandWarningsShape;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly extraTokens: ReadonlyArray<string>;
  readonly rendererMode: RendererMode;
  readonly signal: AbortSignal | undefined;
  /** This command runs the user's own process, so a host SIGINT prints nothing (see `quietInterruption`). */
  readonly quietInterruption: boolean;
  readonly documentOutput: boolean | undefined;
  readonly render: ((value: A, ctx: RenderContext) => RenderedResult) | undefined;
  readonly formatError: (failure: ProjectedFailure, redactor: Redactor) => string;
  readonly formatErrorAlreadyRedacted: boolean | undefined;
  readonly redactionTokens: ((value: A) => ReadonlyArray<string>) | undefined;
  readonly errorExitCode: (error: unknown) => number;
  readonly onRedactor: ((redactor: Redactor) => void) | undefined;
  /** The exit the run is traced with: its failure, or the `--jq` failure that replaced its document. */
  readonly setResultExit: (exit: Exit.Exit<unknown, unknown>) => void;
}

/** The human result: the command's captured render, in order, then its rendered text. */
const humanResult = (rendered: RenderedOutput | undefined, text: string | undefined) => [
  ...(rendered ?? []),
  ...(text === undefined ? [] : [resultLine(text)]),
];

export const makeTerminalPlanners = <A>(deps: TerminalPlanDeps<A>) => {
  const { redaction, machineTerminal, sourceEnv, extraTokens, signal } = deps;
  const tokensFor = (value: A): ReadonlyArray<string> => deps.redactionTokens?.(value) ?? [];
  const onJqFailure = (failure: JqExpressionError) => deps.setResultExit(Exit.fail(failure));

  const humanResultText = (value: A, proxyDefaultDomain: string | undefined) =>
    renderBuiltInHumanResult({
      redaction,
      value,
      resultSchema: deps.resultSchema,
      render: deps.render,
      renderContext: deps.renderContext,
      sourceEnv,
      redactionTokens: [...extraTokens, ...tokensFor(value)],
      proxyDefaultDomain,
      onRedactor: deps.onRedactor,
    });

  const planFailed = Effect.fnUntraced(function* (settled: FailedCommand<A>) {
    const { cause, retained } = settled;
    deps.setResultExit(Exit.failCause(cause));
    const redactor = yield* redaction.forProfile("secrets", { sourceEnv, redactionTokens: extraTokens });
    yield* recordCliDefect(cause, redactor, deps.io);
    const outcome = commandFailureOutcome(cause, signal);
    const { kind, error, additionalErrors } = outcome;
    const exitCode =
      retained?.exitCode ??
      (Cause.hasInterruptsOnly(cause)
        ? commandInterruptionExitCode(signal)
        : kind === "typed"
          ? deps.errorExitCode(error)
          : 1);
    const evidence = yield* failureEvidenceLine(error);
    const diagnostics = evidence === undefined ? [] : [diagnosticLine(evidence)];
    if (machineTerminal !== undefined) {
      const plan = yield* deps.planMachineDocument(
        machineTerminal,
        {
          outcome: retained === undefined ? outcome : { ...outcome, value: retained.value },
          redactionTokens: retained === undefined ? [] : tokensFor(retained.value),
          deprecations: settled.deprecations,
        },
        exitCode,
        onJqFailure,
      );
      return { writes: [...plan.lines.map(resultLine), ...diagnostics], exitCode: plan.exitCode };
    }
    const text =
      retained === undefined || deps.liveOutput
        ? undefined
        : yield* humanResultText(retained.value, undefined);
    const formatted = deps.formatError({ error, additionalErrors }, redactor);
    const message = deps.formatErrorAlreadyRedacted === true ? formatted : redactor.redactString(formatted);
    // Failure notices (for example what an incomplete start left in place) follow the error.
    const notices = (yield* deps.commandWarnings.failureNotices).map((notice) =>
      warningMessage(redactor.redactString(notice)),
    );
    // A command that runs the user's own process ends on the user's own Ctrl+C, so nothing
    // but an explicitly requested diagnostic is said beyond the terminal's echo. Anything a
    // cleanup left behind keeps the report.
    if (
      deps.quietInterruption &&
      isHostSigintInterruption(cause, signal) &&
      notices.length === 0 &&
      retained === undefined
    )
      return {
        writes: [...diagnostics, ...interruptionFreshLine(deps.io)],
        exitCode,
      };
    return {
      writes: [
        ...humanResult(retained?.rendered, text),
        ...diagnostics,
        diagnosticLine(
          deps.rendererMode === "lando" && streamStyle(deps.io.isTTY === true, deps.io.colorMode).styled
            ? dimBugReportDetails(message)
            : message,
        ),
        ...notices,
      ],
      exitCode,
    };
  });

  const planCompleted = Effect.fnUntraced(function* (settled: CompletedCommand<A>) {
    const { completed } = settled;
    // A command-owned document replaces the envelope only on a plain success.
    const document = deps.documentOutput === true && completed._tag === "success";
    if (machineTerminal !== undefined && !document) {
      const input = {
        outcome: completed,
        redactionTokens: tokensFor(completed.value),
        deprecations: settled.deprecations,
      };
      // A result that cannot be encoded is reported as the run's failure instead.
      return yield* deps.planMachineDocument(machineTerminal, input, completed.exitCode, onJqFailure).pipe(
        Effect.map(
          (plan): TerminalDocument => ({ writes: plan.lines.map(resultLine), exitCode: plan.exitCode }),
        ),
        Effect.catchCause((cause) =>
          planFailed({ _tag: "failed", cause, deprecations: settled.deprecations }),
        ),
      );
    }
    const text = deps.liveOutput
      ? undefined
      : yield* humanResultText(completed.value, settled.proxyDefaultDomain);
    return { writes: humanResult(settled.rendered, text), exitCode: completed.exitCode };
  });

  /** The settled run's terminal document, or nothing when the run ends silently. */
  const planTerminal = (
    settled: SettledCommand<A>,
  ): Effect.Effect<TerminalDocument | undefined, unknown, RedactionService> => {
    switch (settled._tag) {
      case "silent":
        return Effect.succeed(undefined);
      case "completed":
        return planCompleted(settled);
      case "failed":
        return planFailed(settled);
      default:
        return settled satisfies never;
    }
  };

  return { planTerminal };
};
