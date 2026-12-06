import { RuntimeCwd } from "@lando/engine/runtime/cwd";
import type { EventCommandExecutorInput } from "@lando/engine/services/event-command-executor";
import { EventCommandExecutor } from "@lando/engine/services/event-command-executor";
import { type ShellRedactionCarrier, withShellRedactionTokens } from "@lando/engine/services/shell-runner";
import { withResolvedCwd } from "@lando/landofile/app-resolution";
import { toolingInputRedactionTokens } from "@lando/landofile/tooling-input-redaction";
import { classifyLoweredEnvRedaction, planRedactionValues } from "@lando/redaction/plan-values";
import { RedactionService } from "@lando/redaction/service";
import * as RendererOutput from "@lando/renderer/output";
import {
  FailureRoleAnnotation,
  commandFailureCause,
  failureOutcomeFromCause,
} from "@lando/sdk/command-result";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { InteractionService, Renderer, StreamFrameSink } from "@lando/sdk/services";
import { Cause, Context, Effect, Layer, Option } from "effect";
import { nonInteractiveView } from "../interaction/service";
import { CliInvocation } from "../runtime/invocation-context";
import { BuiltInCommandCatalog } from "./built-in-command-catalog-service";
import { type BuiltInCommandEntry, embeddingExemptErrorForCommand } from "./built-in-command-registry";
import { makeNestedCommandInvocation, runCommandLifecycle } from "./command-lifecycle";
import { notImplementedErrorForSpec } from "./deferred-commands";
import { validateEventCommandInput } from "./event-command-input";
import { presentEventCommandResult } from "./event-command-presentation";
import { resolveEventCommandTarget } from "./event-command-target";
import { withRedactedRenderer } from "./redacted-renderer";

const silentRenderer = Renderer.of({
  id: "silent",
  capabilities: RENDERER_CAPABILITIES_NONE,
  message: {
    info: () => Effect.void,
    warn: () => Effect.void,
    error: () => Effect.void,
  },
  output: {
    stdout: () => Effect.void,
    stderr: () => Effect.void,
  },
});

export const makeEventCommandExecutor = (
  runtimeContext: Context.Context<unknown>,
  fixedEntries: ReadonlyArray<BuiltInCommandEntry> = [],
): Context.Service.Shape<typeof EventCommandExecutor> =>
  EventCommandExecutor.of({
    validate: Effect.fn("EventCommandExecutor.validate")(function* (resolved: EventCommandExecutorInput) {
      const target = yield* resolveEventCommandTarget(
        resolved.command,
        runtimeContext,
        fixedEntries,
        resolved.plan,
      );
      if (target.kind === "built-in" && target.builtIn.status.kind === "deferred") {
        return yield* Effect.fail(notImplementedErrorForSpec(target.builtIn.spec));
      }
      if (target.kind === "built-in" && target.builtIn.status.kind === "embedding-exempt") {
        return yield* Effect.fail(embeddingExemptErrorForCommand(target.builtIn));
      }
      if (target.kind !== "tooling")
        yield* validateEventCommandInput(target.spec, {
          flags: resolved.flags,
          args: resolved.args,
          raw: resolved.argv,
        });
    }),
    run: Effect.fn("EventCommandExecutor.run")(function* (
      this: Context.Service.Shape<typeof EventCommandExecutor>,
      resolved: EventCommandExecutorInput,
    ) {
      return yield* Effect.gen(function* () {
        const target = yield* resolveEventCommandTarget(
          resolved.command,
          runtimeContext,
          fixedEntries,
          resolved.plan,
        );
        if (target.kind === "built-in" && target.builtIn.status.kind === "deferred") {
          return yield* Effect.fail(notImplementedErrorForSpec(target.builtIn.spec));
        }
        if (target.kind === "built-in" && target.builtIn.status.kind === "embedding-exempt") {
          return yield* Effect.fail(embeddingExemptErrorForCommand(target.builtIn));
        }
        const input =
          target.kind === "tooling"
            ? {
                flags: resolved.flags,
                args: resolved.args,
                argv: resolved.argv,
                parsedArgv: [],
                interaction: "non-interactive" as const,
              }
            : yield* validateEventCommandInput(target.spec, {
                flags: resolved.flags,
                args: resolved.args,
                raw: resolved.argv,
              });

        const toolingEnv =
          target.kind === "tooling" && target.toolingTask?.env !== undefined
            ? Object.fromEntries(
                Object.entries(target.toolingTask.env).map(([name, value]) => [name, String(value)]),
              )
            : undefined;
        const planValues = resolved.plan === undefined ? undefined : planRedactionValues(resolved.plan);
        const wholeToken = planValues?.wholeTokenValues ?? new Set<string>();
        const classifiedToolingEnv = classifyLoweredEnvRedaction(toolingEnv, {
          wholeToken,
          ...(planValues === undefined ? {} : { publicValues: planValues.publicValues }),
        });
        const inputTokens =
          target.kind === "tooling"
            ? toolingInputRedactionTokens([target.toolingInput], {
                _tag: "NamedMaps",
                flags: input.flags,
                args: input.args,
                passthroughArgv: input.argv,
              })
            : [];
        const shellRedaction: ShellRedactionCarrier = {
          substring: [...(resolved.redactionTokens ?? []), ...classifiedToolingEnv.substring, ...inputTokens],
          wholeToken,
          ...(planValues === undefined ? {} : { publicValues: planValues.publicValues }),
        };
        const lifecycleRedaction = yield* RedactionService;
        if (planValues !== undefined) {
          yield* lifecycleRedaction.registerValues(planValues.substring);
          yield* lifecycleRedaction.registerValues(planValues.wholeToken, { match: "whole-token" });
        }
        yield* lifecycleRedaction.registerValues(shellRedaction.substring);
        yield* lifecycleRedaction.registerValues(classifiedToolingEnv.wholeToken, { match: "whole-token" });
        const inputRedactor = yield* lifecycleRedaction.forProfile("secrets", {
          sourceEnv: (yield* CliInvocation).env,
          redactionTokens: shellRedaction.substring,
          wholeTokenValues: [...(planValues?.wholeToken ?? []), ...classifiedToolingEnv.wholeToken],
        });
        const baseRenderer = yield* Renderer;
        const renderer = resolved.silent === true ? silentRenderer : baseRenderer;

        const hostInteraction = yield* Effect.serviceOption(InteractionService);
        const withCwd = target.spec.run(input).pipe(Effect.provideService(RuntimeCwd, resolved.cwd));
        // A nested command reuses the host's service; a non-interactive dispatch must not prompt.
        const operation =
          Option.isSome(hostInteraction) && input.interaction !== "interactive"
            ? withCwd.pipe(
                Effect.provideService(InteractionService, nonInteractiveView(hostInteraction.value)),
              )
            : withCwd;
        const inCwd = target.spec.namespace === "app" ? withResolvedCwd(resolved.cwd, operation) : operation;
        const streamingMode =
          target.kind !== "built-in"
            ? target.spec.streamingMode
            : typeof target.spec.streamingMode === "function"
              ? target.spec.streamingMode(input)
              : target.spec.streamingMode;
        const streamOwner =
          streamingMode === "live"
            ? yield* RendererOutput.makeStreamFrameSink("text").pipe(
                Effect.provideService(Renderer, renderer),
                Effect.provideService(RedactionService, lifecycleRedaction),
              )
            : undefined;
        const streamingCommand =
          streamOwner === undefined
            ? inCwd
            : inCwd.pipe(
                Effect.provideService(StreamFrameSink, streamOwner.sink),
                Effect.scoped,
                Effect.ensuring(streamOwner.finish()),
              );
        const redactionTokens = shellRedaction.substring;
        const command = withRedactedRenderer(streamingCommand, { redactionTokens }).pipe(
          Effect.provideService(Renderer, renderer),
        );
        const redactedCommand = withShellRedactionTokens(shellRedaction, command);
        const invocation = yield* makeNestedCommandInvocation(target.spec.id, {
          argv: target.kind === "tooling" ? [] : input.argv,
          args: target.kind === "tooling" ? {} : input.args,
          flags: target.kind === "tooling" ? {} : input.flags,
          cwd: resolved.cwd,
        });
        const completion = target.spec.completion;
        const exit = yield* runCommandLifecycle(redactedCommand, {
          invocation,
          ...(completion === undefined ? {} : { completion: (value) => completion(value, input) }),
        }).pipe(Effect.provideService(RedactionService, lifecycleRedaction));
        if (exit._tag === "Success") {
          // Hooks only receive the value produced by this same spec's run.
          const completed = exit.value;
          const exitCode = completed.exitCode;
          const value = completed.value;
          if (resolved.silent !== true) {
            yield* presentEventCommandResult({
              target,
              input,
              value,
              exitCode,
              redactionTokens: [...redactionTokens, ...(target.spec.redactionTokens?.(value) ?? [])],
              redaction: lifecycleRedaction,
            });
          }
          return {
            exitCode,
            stdout:
              target.kind === "tooling" &&
              typeof value === "object" &&
              value !== null &&
              "stdout" in value &&
              typeof value.stdout === "string"
                ? inputRedactor.redactString(value.stdout)
                : "",
            stderr:
              target.kind === "tooling" &&
              typeof value === "object" &&
              value !== null &&
              "stderr" in value &&
              typeof value.stderr === "string"
                ? inputRedactor.redactString(value.stderr)
                : "",
          };
        }
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
        const failure = failureOutcomeFromCause(exit.cause);
        const [reason] = exit.cause.reasons;
        // Only a lone, unscoped defect is converted for event-step mapping; mixed Causes stay fatal.
        return yield* Effect.failCause(
          failure.kind === "defect" &&
            reason !== undefined &&
            exit.cause.reasons.length === 1 &&
            Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation) === undefined
            ? commandFailureCause(exit.cause)
            : exit.cause,
        );
      }).pipe(
        Effect.provide(RedactionService.layer),
        Effect.provide(Context.add(runtimeContext, EventCommandExecutor, this)),
      );
    }),
  });

export const layer = Layer.effect(
  EventCommandExecutor,
  Effect.gen(function* () {
    const context = yield* Effect.context<unknown>();
    const catalog = yield* BuiltInCommandCatalog;
    return makeEventCommandExecutor(context, catalog.entries);
  }),
);
