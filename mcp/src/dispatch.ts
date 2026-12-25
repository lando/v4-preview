/**
 * MCP tool dispatch engine.
 *
 * A projection, not a parallel surface: a tool call resolves to a canonical
 * `LandoCommandSpec`, its input is decoded from the derived schema, the command
 * runs through the retained-runtime `execute` seam (non-interactive), and the
 * result is the command's bounded, redacted `CommandResultEnvelope`. `pre-mcp-call` /
 * `post-mcp-call` events publish for every dispatch, including rejected ones.
 *
 * A dispatched command's own tagged failure surfaces as an `ok: false` envelope
 * (a normal result), not an MCP-level error. MCP-level errors are limited to
 * allowlist rejection and input-schema rejection.
 *
 * Each call records its deprecated-surface uses in its own `DeprecationRecorder`,
 * so calls running concurrently on the retained runtime, and calls before or
 * after it, never see each other's records in `deprecations`.
 */

import { CommandWarnings, makeCommandWarnings } from "@lando/engine/services/command-warnings";
import { EventRedactionTokens } from "@lando/engine/services/event-service";
import { RedactionService } from "@lando/redaction/service";
import {
  type CommandResultOutcome,
  failureOutcomeFromCause,
  normalizeDefect,
} from "@lando/sdk/command-result";
import { McpToolInputError, McpToolNotAllowedError, McpTransportError } from "@lando/sdk/errors";
import type { LandoEvent } from "@lando/sdk/events";
import { type Redactor, collectSensitiveInputTokens } from "@lando/sdk/secrets";
import { DeprecationRecorder, Logger, makeDeprecationRecorder } from "@lando/sdk/services";
import { Cause, Clock, Effect, Option, Schema } from "effect";
import { isMcpNeverAllowed } from "./allowlist";
import { boundedEventString, postEvent, preEvent } from "./call-events";
import { encodeCallResult, envelopeTag, mcpToolNotAllowedError } from "./dispatch-outcome";
import { OutputCapture } from "./output-capture";
import { encodeProgressFrame } from "./progress";
import { type McpCommandEntry, type McpCommandSpec, type McpToolInput, validateToolInput } from "./registry";
import { inspectMcpCommandOutcome } from "./result-inspector";

export type McpDispatchError = McpToolNotAllowedError | McpToolInputError | McpTransportError;

export interface McpToolCallRequest {
  readonly toolId: string;
  readonly input?: McpToolInput;
}

export interface McpDispatchResult {
  /** The redacted `CommandResultEnvelope` object returned to the MCP client. */
  readonly envelope: import("effect").Schema.Json;
  /** `true` when the dispatched command succeeded (`envelope.ok === true`). */
  readonly ok: boolean;
  /** JSON for the MCP text block, serialized from the projected envelope. */
  readonly text: string;
}

export interface McpProgressFrame {
  readonly _tag: "stdout" | "stderr";
  readonly chunk: string;
  readonly service?: string;
  readonly source?: string;
}

export type McpNotify = (frame: unknown) => Effect.Effect<void, McpTransportError>;

/**
 * Runs a resolved command against the retained runtime and returns a
 * success/failure outcome. Interrupts propagate (cancellation), so this seam
 * must not swallow them.
 */
export type McpExecute = (
  entry: McpCommandEntry,
  runInput: McpRunInput,
) => Effect.Effect<CommandResultOutcome, never>;

export interface McpRunInput {
  readonly argv: ReadonlyArray<string>;
  readonly parsedArgv?: ReadonlyArray<string>;
  readonly flags: Record<string, unknown>;
  readonly args: Record<string, unknown>;
  readonly interaction: "non-interactive";
  readonly appPath?: string;
  /** Directory the session started in; unlike the per-call cwd, callers cannot widen it. */
  readonly sessionCwd?: string;
}

/**
 * The owner a call resolved to. `Selected` carries the entry every later stage uses and the
 * executor bound to its app generation; `OwnerFailed` preserves the selected owner's own tagged
 * load failure so dispatch never falls back to another owner.
 */
export type McpToolSelection =
  | { readonly _tag: "Selected"; readonly entry: McpCommandEntry; readonly execute: McpExecute }
  | { readonly _tag: "OwnerFailed"; readonly commandId: string; readonly outcome: CommandResultOutcome };

export interface McpDispatchDeps {
  /** Lexical lookup for pre-admission redaction and events; also the default selection source. */
  readonly registry: ReadonlyMap<string, McpCommandEntry>;
  readonly effective: ReadonlySet<string>;
  readonly allowlistSource: string;
  readonly redactor: Redactor;
  readonly resultRedactor: (tokens: ReadonlyArray<string>) => Effect.Effect<Redactor>;
  /** Default executor for calls without `select`. */
  readonly execute?: McpExecute;
  /**
   * Resolves the call's target owner before input validation. Without it, the call selects
   * `registry` by id, authorizes against `effective`, and runs through `execute`.
   */
  readonly select?: (request: McpToolCallRequest) => Effect.Effect<McpToolSelection, McpDispatchError>;
  readonly notify?: McpNotify;
  readonly publish?: (event: LandoEvent) => Effect.Effect<void, unknown>;
  readonly now?: () => number;
  readonly rejection?: McpDispatchError;
  readonly capture?: OutputCapture;
}

const nowMs = (deps: McpDispatchDeps) =>
  deps.now === undefined ? Clock.currentTimeMillis : Effect.sync(deps.now);

const specInputRedactionTokens = (spec: McpCommandSpec | undefined, input: unknown): readonly string[] => {
  const record = typeof input === "object" && input !== null ? input : undefined;
  return [
    ...(spec?.inputRedactionTokens?.(input ?? {}) ?? []),
    ...collectSensitiveInputTokens(
      record === undefined ? undefined : Reflect.get(record, "flags"),
      spec?.flags,
    ),
    ...collectSensitiveInputTokens(
      record === undefined ? undefined : Reflect.get(record, "args"),
      spec?.args,
    ),
  ];
};

/** Lexical classification only: authoritative tooling admission still runs against the current target. */
export const registerToolInputRedaction = Effect.fnUntraced(function* (
  spec: McpCommandSpec | undefined,
  input: unknown,
) {
  const tokens = specInputRedactionTokens(spec, input);
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) yield* redaction.value.registerValues(tokens);
  return tokens;
});

const appRefSummary = (deps: McpDispatchDeps, input: McpToolInput | undefined): string | undefined =>
  input?.appPath === undefined ? undefined : boundedEventString(deps.redactor, input.appPath);

const emit = (deps: McpDispatchDeps, event: LandoEvent): Effect.Effect<void> =>
  deps.publish === undefined ? Effect.void : deps.publish(event).pipe(Effect.catch(() => Effect.void));

const emitProgressFrame = (
  deps: McpDispatchDeps,
  frame: McpProgressFrame,
  redactor: Redactor,
): Effect.Effect<void, McpTransportError> =>
  deps.notify === undefined
    ? Effect.void
    : encodeProgressFrame(frame, redactor).pipe(
        Effect.flatMap((encoded) => deps.notify?.(encoded) ?? Effect.void),
      );

/**
 * Dispatch a single MCP tool call. Resolves to the redacted command envelope, or
 * fails with an MCP-level error for calls that never reach the command.
 * Publishes `pre-mcp-call` before the decision and `post-mcp-call` after — for
 * every call, including rejected ones.
 */
export const dispatchTool = Effect.fn("McpService.dispatchTool")(function* (
  request: McpToolCallRequest,
  dependencies: McpDispatchDeps,
): Effect.fn.Return<McpDispatchResult, McpDispatchError> {
  const entry = dependencies.registry.get(request.toolId);
  const inputTokens = yield* registerToolInputRedaction(entry?.spec, request.input);
  const deps =
    inputTokens.length === 0
      ? dependencies
      : { ...dependencies, redactor: yield* dependencies.resultRedactor(inputTokens) };
  const startedAt = yield* nowMs(deps);
  let appRef: ReturnType<typeof appRefSummary>;
  switch (entry?.kind) {
    case "tooling":
      appRef = undefined;
      break;
    case "command":
    case undefined:
      appRef = appRefSummary(deps, request.input);
      break;
    default:
      return entry satisfies never;
  }
  const commandId = entry?.spec.id ?? request.toolId;
  const recorder = makeDeprecationRecorder();
  const warnings = makeCommandWarnings();
  let tokens: readonly string[] = inputTokens;
  let capture: OutputCapture | undefined;
  const captureForResult = () => {
    if (capture === undefined) {
      const output = deps.capture ?? new OutputCapture();
      output.redactValues(tokens);
      capture = output;
    }
    return capture;
  };

  yield* emit(deps, preEvent(deps, { toolId: request.toolId, commandId, appRef }, startedAt));

  const emitPost = Effect.fnUntraced(function* (
    outcome: "success" | "failure",
    failureDetail: string | undefined,
  ) {
    const now = yield* nowMs(deps);
    yield* emit(
      deps,
      postEvent(
        deps,
        {
          toolId: request.toolId,
          commandId,
          appRef,
          outcome,
          durationMs: now - startedAt,
          failureDetail,
        },
        now,
      ),
    );
  });

  const failureResult = Effect.fnUntraced(function* (
    command: string,
    outcome: CommandResultOutcome,
    redactor: Redactor,
  ) {
    const result = yield* encodeCallResult(command, outcome, {
      resultSchema: Schema.Unknown,
      warnings,
      redactor,
      capture: captureForResult(),
      deprecations: yield* recorder.records(),
    });
    yield* emitPost("failure", envelopeTag(result.envelope));
    return result;
  });

  const runSelected = Effect.fnUntraced(function* (
    entry: McpCommandEntry,
    execute: McpExecute,
  ): Effect.fn.Return<McpDispatchResult, McpDispatchError> {
    const selectedTokens = yield* registerToolInputRedaction(entry.spec, request.input);
    if (selectedTokens.length > 0) tokens = [...tokens, ...selectedTokens];
    const validated = yield* Effect.try({
      try: () => validateToolInput(entry.spec, request.input),
      catch: (error) =>
        error instanceof McpToolInputError
          ? error
          : new McpToolInputError({
              message: `Invalid input for tool ${request.toolId}.`,
              toolId: request.toolId,
              remediation: "Provide input matching the tool's derived schema.",
            }),
    });

    const runInput: McpRunInput = {
      argv: [],
      flags: validated.flags,
      args: validated.args,
      interaction: "non-interactive",
      ...(request.input?.appPath === undefined ? {} : { appPath: request.input.appPath }),
    };

    const rawOutcome = yield* execute(entry, runInput).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provideService(EventRedactionTokens, [...(yield* EventRedactionTokens), ...tokens]),
    );
    const outcome = yield* inspectMcpCommandOutcome(rawOutcome);
    tokens = [
      ...tokens,
      ...(Object.hasOwn(outcome, "value") ? (entry.spec.redactionTokens?.(outcome.value) ?? []) : []),
    ];
    const redactor = yield* deps.resultRedactor(tokens);
    const capture = captureForResult();
    if (Object.hasOwn(outcome, "value")) {
      for (const frame of entry.spec.streamFrames?.(outcome.value) ?? []) {
        yield* encodeProgressFrame(frame, redactor, capture);
        yield* emitProgressFrame(deps, frame, redactor);
      }
    }
    const result = yield* encodeCallResult(entry.spec.id, outcome, {
      resultSchema: entry.spec.resultSchema,
      warnings,
      capture,
      redactor,
      deprecations: yield* recorder.records(),
    });
    yield* emitPost(result.ok ? "success" : "failure", result.ok ? undefined : envelopeTag(result.envelope));
    return result;
  });

  const run: Effect.Effect<McpDispatchResult, McpDispatchError> = Effect.gen(function* () {
    if (deps.rejection !== undefined) return yield* Effect.fail(deps.rejection);
    const unavailable = (): McpTransportError =>
      new McpTransportError({
        message: `Tool ${request.toolId} is not available in the active MCP registry.`,
        remediation:
          "Enable MCP tooling for tooling-backed ids, or remove the id from mcp.allow/--allow for this session.",
      });

    if (isMcpNeverAllowed(request.toolId)) {
      return yield* new McpToolNotAllowedError({
        message: `Tool ${request.toolId} can never run through MCP.`,
        toolId: request.toolId,
        effectiveAllowlist: [...deps.effective].sort((a, b) => a.localeCompare(b)),
        source: deps.allowlistSource,
        remediation: `Run \`lando ${request.toolId}\` interactively from a terminal; MCP cannot start it.`,
      });
    }
    const selection: McpToolSelection =
      deps.select === undefined
        ? yield* Effect.gen(function* () {
            if (!deps.effective.has(request.toolId))
              return yield* Effect.fail(mcpToolNotAllowedError(request.toolId, deps));
            const execute = deps.execute;
            if (entry === undefined || execute === undefined) return yield* Effect.fail(unavailable());
            return { _tag: "Selected" as const, entry, execute };
          })
        : yield* deps.select(request);
    if (selection._tag === "OwnerFailed")
      return yield* failureResult(selection.commandId, selection.outcome, yield* deps.resultRedactor(tokens));
    return yield* runSelected(selection.entry, selection.execute);
  });

  const exit = yield* Effect.exit(
    Effect.interruptible(run).pipe(Effect.provideService(DeprecationRecorder, recorder)),
  );
  if (exit._tag === "Success") return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) {
    yield* emitPost("failure", "Interrupted");
    return yield* Effect.interrupt;
  }
  const failure = failureOutcomeFromCause(exit.cause, normalizeDefect);
  if (failure.kind === "typed" && failure.source === "fail" && failure.additionalErrors.length === 0) {
    yield* emitPost("failure", failure.error._tag);
    return yield* Effect.failCause(exit.cause);
  }
  const redactor = yield* deps.resultRedactor(tokens);
  const logger = yield* Effect.serviceOption(Logger);
  if (Option.isSome(logger)) {
    yield* logger.value
      .debug("MCP command defect", { cause: redactor.redactString(Cause.pretty(exit.cause)) })
      .pipe(Effect.ignore);
  }
  return yield* failureResult(commandId, failure, redactor);
}, Effect.uninterruptible);
