import { withFreshProviderSelectionScope } from "@lando/engine/providers/selection-cache";
import * as LandoEventService from "@lando/engine/services/event-service";
import { RedactionService } from "@lando/redaction/service";
import {
  type CompletedCommandResult,
  type FailureOutcome,
  failureOutcomeFromCause,
  normalizeDefect,
  redactValueWithPolicy,
  resolveCommandCompletion,
  structuralRedaction,
} from "@lando/sdk/command-result";
import type { LandoInUseError } from "@lando/sdk/errors";
import { CliCommandErrorEvent, CliCommandInitEvent, CliCommandRunEvent } from "@lando/sdk/events";
import type { CommandCompletion } from "@lando/sdk/schema";
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";
import { EventService, type LandoEvent, Logger, OnlineAcquisition } from "@lando/sdk/services";
import { Cause, Clock, Context, DateTime, Effect, Exit, Option, Schema } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { BUILT_IN_COMMAND_META_BY_ID } from "./built-in-command-meta";
import { withCommandInUse } from "./command-in-use";
import {
  summarizeInvocationArgv,
  summarizeInvocationFlags,
  summarizeInvocationRecord,
} from "./invocation-summary";
import { isLifecyclePreview } from "./lifecycle-preview";
import { formatFlagDefsForCommand } from "./spec/format-capabilities";

export interface CliInvocationSnapshot {
  readonly commandId: string;
  readonly argv: ReadonlyArray<string>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly flags: Readonly<Record<string, unknown>>;
  /** Resolved CLI dispatcher selections (format, renderer, color, log-level); kept separate from command flags. */
  readonly dispatcherFlags?: Readonly<Record<string, unknown>>;
  /** Command-declared flag specs used to prove safe non-secret lifecycle flag values; never serialized. */
  readonly flagDefinitions?: Readonly<Record<string, unknown>>;
  /** Command-declared arg specs used for pre-execution sensitive value registration; never serialized. */
  readonly argDefinitions?: Readonly<Record<string, unknown>>;
  readonly cwd: string;
  readonly app?: {
    readonly kind: "user" | "global" | "scratch";
    readonly id: string;
    readonly root: string;
  };
  readonly invocationId?: string;
  readonly parentInvocationId?: string;
}

export interface CommandLifecycleOptions<A> {
  readonly invocation: CliInvocationSnapshot;
  readonly completion?: (value: A) => CommandCompletion;
  readonly failureExitCode?: (error: unknown) => number | undefined;
  readonly interruptionExitCode?: () => number;
  /** Runs after the init event is published and before the command starts. */
  readonly onInitialized?: Effect.Effect<void>;
}

const CurrentCommandInvocation = Context.Reference<CliInvocationSnapshot | undefined>(
  "@lando/core/CurrentCommandInvocation",
  {
    defaultValue: () => undefined,
  },
);

export interface NestedCommandInvocationInput {
  readonly argv: ReadonlyArray<string>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly flagDefinitions?: Readonly<Record<string, unknown>>;
  readonly argDefinitions?: Readonly<Record<string, unknown>>;
  readonly cwd?: string;
}

export const makeNestedCommandInvocation = (
  commandId: string,
  input: NestedCommandInvocationInput,
): Effect.Effect<CliInvocationSnapshot> =>
  CurrentCommandInvocation.pipe(
    Effect.flatMap((parent) =>
      Effect.map(CliInvocation, (invocation) => ({
        commandId,
        argv: input.argv,
        args: input.args,
        flags: input.flags,
        ...(input.flagDefinitions === undefined ? {} : { flagDefinitions: input.flagDefinitions }),
        ...(input.argDefinitions === undefined ? {} : { argDefinitions: input.argDefinitions }),
        cwd: input.cwd ?? parent?.cwd ?? invocation.cwd,
        invocationId: newInvocationId(),
        ...(parent?.invocationId === undefined ? {} : { parentInvocationId: parent.invocationId }),
      })),
    ),
  );

export const newInvocationId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replaceAll("-", "");
  }
  return `inv_${DateTime.toEpochMillis(DateTime.nowUnsafe()).toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
};

export const withCommandEventService = <A, E, R>(
  effect: Effect.Effect<A, E, R | EventService>,
): Effect.Effect<A, E, R> =>
  Effect.serviceOption(EventService).pipe(
    Effect.flatMap((eventService) =>
      Option.isSome(eventService)
        ? effect.pipe(Effect.provideService(EventService, eventService.value))
        : effect.pipe(Effect.provide(LandoEventService.layer)),
    ),
  );

const failureIdentity = (
  failure: FailureOutcome,
): Pick<CliCommandErrorEvent, "failureTag" | "additionalFailures"> => {
  const tagOf = (value: unknown): string =>
    typeof value === "object" && value !== null && "_tag" in value && typeof value._tag === "string"
      ? value._tag
      : "Failure";
  const additionalFailures = failure.additionalErrors.map(({ error, role }) => ({
    failureTag: tagOf(error),
    role,
  }));
  const [first, ...rest] = additionalFailures;
  return {
    failureTag: tagOf(failure.error),
    ...(first === undefined ? {} : { additionalFailures: [first, ...rest] }),
  };
};

const publishRedacted = Effect.fnUntraced(
  function* <A extends LandoEvent, I>(schema: Schema.Codec<A, I>, event: I) {
    const redaction = yield* RedactionService;
    const events = yield* EventService;
    const redactor = yield* redaction.forProfile("secrets", { hostEnv: (yield* CliInvocation).env });
    const decoded = yield* Schema.decodeUnknownEffect(schema)(
      redactValueWithPolicy(redactor, structuralRedaction(schema), event),
    );
    yield* events.publish(decoded);
  },
  Effect.catchCause((cause) =>
    Effect.serviceOption(Logger).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (logger) =>
            logger
              .debug("CLI lifecycle event publication failed.", { cause: Cause.pretty(cause) })
              .pipe(Effect.catch(() => Effect.void)),
        }),
      ),
    ),
  ),
);

type LifecycleExit<A, E> = Exit.Exit<CompletedCommandResult<A>, E | LandoInUseError>;

export const runCommandLifecycle: <A, E, R>(
  command: Effect.Effect<A, E, R>,
  options: CommandLifecycleOptions<A>,
) => Effect.Effect<LifecycleExit<A, E>, never, R | RedactionService> = Effect.fnUntraced(
  function* <A, E, R>(command: Effect.Effect<A, E, R>, options: CommandLifecycleOptions<A>) {
    const startedAt = yield* Clock.currentTimeMillis;
    const invocationId = options.invocation.invocationId ?? newInvocationId();
    const parentInvocationId = options.invocation.parentInvocationId;
    const invocationSnapshot: CliInvocationSnapshot = {
      ...options.invocation,
      invocationId,
    };
    const meta = BUILT_IN_COMMAND_META_BY_ID[options.invocation.commandId];
    const flagDefinitions =
      options.invocation.flagDefinitions ?? (meta === undefined ? undefined : formatFlagDefsForCommand(meta));
    const argDefinitions = options.invocation.argDefinitions ?? meta?.args;
    const sensitiveTokens = [
      ...collectSensitiveInputTokens(options.invocation.flags, flagDefinitions),
      ...collectSensitiveInputTokens(options.invocation.args, argDefinitions),
    ];
    if (sensitiveTokens.length > 0) {
      yield* (yield* RedactionService).registerValues(sensitiveTokens);
    }
    const invocation = {
      commandId: options.invocation.commandId,
      argv: summarizeInvocationArgv(options.invocation.argv),
      args: summarizeInvocationRecord(options.invocation.args),
      flags: summarizeInvocationFlags(
        options.invocation.flags,
        flagDefinitions,
        options.invocation.dispatcherFlags,
      ),
      cwd: options.invocation.cwd,
      ...(options.invocation.app === undefined ? {} : { app: options.invocation.app }),
      invocationId,
      ...(parentInvocationId === undefined ? {} : { parentInvocationId }),
      timestamp: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
    };
    const publish = isLifecyclePreview(options.invocation.commandId, options.invocation.flags)
      ? () => Effect.void
      : publishRedacted;
    yield* publish(CliCommandInitEvent, {
      _tag: `cli-${options.invocation.commandId}-init`,
      ...invocation,
    });
    if (options.onInitialized !== undefined) yield* options.onInitialized;
    const outcome = yield* Effect.exit(
      withFreshProviderSelectionScope(command).pipe(
        Effect.scoped,
        Effect.map((value) =>
          resolveCommandCompletion(options.invocation.commandId, value, options.completion),
        ),
      ),
    ).pipe(Effect.provideService(CurrentCommandInvocation, invocationSnapshot));
    const finishedAt = yield* Clock.currentTimeMillis;
    const terminal = {
      ...invocation,
      timestamp: DateTime.formatIso(DateTime.makeUnsafe(finishedAt)),
      durationMs: Math.max(0, finishedAt - startedAt),
    };
    if (Exit.isSuccess(outcome)) {
      if (outcome.value._tag === "failure") {
        yield* publish(CliCommandErrorEvent, {
          _tag: `cli-${options.invocation.commandId}-error`,
          ...terminal,
          exitCode: outcome.value.exitCode,
          failureTag: "LandoCommandError",
        });
        return outcome;
      }
      yield* publish(CliCommandRunEvent, {
        _tag: `cli-${options.invocation.commandId}-run`,
        ...terminal,
        exitCode: outcome.value.exitCode,
      });
    } else {
      const failure = failureOutcomeFromCause(outcome.cause, normalizeDefect);
      const interrupted = failure.kind === "none" && Cause.hasInterruptsOnly(outcome.cause);
      let exitCode = 1;
      if (interrupted) exitCode = options.interruptionExitCode?.() ?? 1;
      else if (failure.kind === "typed") exitCode = options.failureExitCode?.(failure.error) ?? 1;
      yield* publish(CliCommandErrorEvent, {
        _tag: `cli-${options.invocation.commandId}-error`,
        ...terminal,
        exitCode,
        ...(interrupted ? { failureTag: "Interrupted" } : failureIdentity(failure)),
      });
    }
    return outcome;
  },
  (body, _command, options) =>
    body.pipe(
      Effect.provideService(
        OnlineAcquisition,
        BUILT_IN_COMMAND_META_BY_ID[options.invocation.commandId]?.onlineAcquisition === true,
      ),
    ),
  withCommandEventService,
  (body, _command, options) =>
    withCommandInUse(options.invocation.commandId, body).pipe(
      Effect.catch((error) => Effect.succeed(Exit.fail(error))),
    ),
);
