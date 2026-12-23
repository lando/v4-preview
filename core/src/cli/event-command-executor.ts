import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { isLibraryRenderer } from "@lando/engine/runtime/bootstrap-layer-support";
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
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";
import { InteractionService, Renderer, RuntimeCwd, StreamFrameSink } from "@lando/sdk/services";
import { Cause, Context, Effect, Layer, Option } from "effect";
import { nonInteractiveView } from "../interaction/service";
import { CliInvocation } from "../runtime/invocation-context";
import { BuiltInCommandCatalog } from "./built-in-command-catalog-service";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { ChildOutput } from "./child-output";
import { flagDefinitionsForCommand } from "./command-input";
import { makeNestedCommandInvocation, runCommandLifecycle } from "./command-lifecycle";
import { validateEventCommandInput } from "./event-command-input";
import { presentEventCommandResult } from "./event-command-presentation";
import { resolveEventCommandTarget } from "./event-command-target";
import { withPluginInvocationConsent } from "./plugin-invocation-consent";
import { withRunOutput } from "./run-output";
import { embeddingExemptErrorForMeta, notImplementedErrorForMeta } from "./spec/command-spec";

/** A step's own flags are its only consent: no terminal, outer `--yes`, or MCP client answers for it. */
const noConfirmationPrompt = ConfirmationPrompt.of({
  canPresent: false,
  confirm: () => Effect.succeed("unavailable"),
});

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
    document: () => Effect.void,
  },
});

const sensitiveEventCommandTokens = (
  resolved: Pick<EventCommandExecutorInput, "flags" | "args">,
  target: Effect.Success<ReturnType<typeof resolveEventCommandTarget>>,
): ReadonlyArray<string> => {
  const flagDefinitions =
    target.kind === "built-in"
      ? flagDefinitionsForCommand(target.builtIn.meta)
      : target.kind === "plugin"
        ? target.spec.flags
        : undefined;
  const argDefinitions = target.kind === "tooling" ? undefined : target.spec.args;
  return [
    ...collectSensitiveInputTokens(resolved.flags, flagDefinitions),
    ...collectSensitiveInputTokens(resolved.args, argDefinitions),
  ];
};

const mergeExecutorContext = (
  runtimeContext: Context.Context<unknown>,
  callerContext: Context.Context<never>,
): Context.Context<unknown> => {
  const merged = Context.merge(runtimeContext, callerContext);
  const runtimeRenderer = Context.getOrUndefined(runtimeContext, Renderer);
  if (runtimeRenderer !== undefined && !isLibraryRenderer(runtimeRenderer)) {
    // Restore the base renderer, not the caller's separate run-output owner reference.
    return Context.add(merged, Renderer, runtimeRenderer);
  }
  return merged;
};

export const makeEventCommandExecutor = (
  runtimeContext: Context.Context<unknown>,
  fixedEntries: ReadonlyArray<BuiltInCommandEntry> = [],
): Context.Service.Shape<typeof EventCommandExecutor> =>
  EventCommandExecutor.of({
    validate: Effect.fn("EventCommandExecutor.validate")(function* (resolved: EventCommandExecutorInput) {
      const callerContext = yield* Effect.context<never>();
      const mergedContext = mergeExecutorContext(runtimeContext, callerContext);
      const target = yield* resolveEventCommandTarget(
        resolved.command,
        mergedContext,
        fixedEntries,
        resolved.plan,
      );
      if (target.kind === "built-in" && target.builtIn.meta.unavailable !== undefined) {
        return yield* Effect.fail(notImplementedErrorForMeta(target.builtIn.meta));
      }
      if (target.kind === "built-in" && target.builtIn.meta.embeddingExempt !== undefined) {
        return yield* Effect.fail(embeddingExemptErrorForMeta(target.builtIn.meta));
      }
      if (target.kind !== "tooling") {
        const tokens = sensitiveEventCommandTokens(resolved, target);
        if (tokens.length > 0) {
          const redaction = Context.getOption(mergedContext, RedactionService);
          if (Option.isSome(redaction)) yield* redaction.value.registerValues(tokens);
        }
        yield* validateEventCommandInput(target.spec, {
          flags: resolved.flags,
          args: resolved.args,
          raw: resolved.argv,
        });
      }
    }),
    run: Effect.fn("EventCommandExecutor.run")(function* (
      this: Context.Service.Shape<typeof EventCommandExecutor>,
      resolved: EventCommandExecutorInput,
    ) {
      const callerContext = yield* Effect.context<never>();
      const mergedContext = Context.add(
        mergeExecutorContext(runtimeContext, callerContext),
        EventCommandExecutor,
        this,
      );
      return yield* Effect.gen(function* () {
        const target = yield* resolveEventCommandTarget(
          resolved.command,
          mergedContext,
          fixedEntries,
          resolved.plan,
        );
        if (target.kind === "built-in" && target.builtIn.meta.unavailable !== undefined) {
          return yield* Effect.fail(notImplementedErrorForMeta(target.builtIn.meta));
        }
        if (target.kind === "built-in" && target.builtIn.meta.embeddingExempt !== undefined) {
          return yield* Effect.fail(embeddingExemptErrorForMeta(target.builtIn.meta));
        }
        const invocationFlagDefinitions =
          target.kind === "built-in"
            ? flagDefinitionsForCommand(target.builtIn.meta)
            : target.kind === "plugin"
              ? target.spec.flags
              : undefined;
        const invocationArgDefinitions = target.kind === "tooling" ? undefined : target.spec.args;
        const lifecycleRedaction = yield* RedactionService;
        const sensitiveFlagTokens = sensitiveEventCommandTokens(resolved, target);
        if (sensitiveFlagTokens.length > 0) {
          yield* lifecycleRedaction.registerValues(sensitiveFlagTokens);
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
          substring: [
            ...(resolved.redactionTokens ?? []),
            ...sensitiveFlagTokens,
            ...classifiedToolingEnv.substring,
            ...inputTokens,
          ],
          wholeToken,
          ...(planValues === undefined ? {} : { publicValues: planValues.publicValues }),
        };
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
        const childOutput = yield* ChildOutput;
        const suppressOutput =
          resolved.silent === true || (childOutput !== undefined && childOutput.stream === undefined);
        const baseRenderer = yield* Renderer;
        const renderer = suppressOutput ? silentRenderer : baseRenderer;

        const hostInteraction = yield* Effect.serviceOption(InteractionService);
        const run =
          target.kind === "plugin"
            ? withPluginInvocationConsent(() => target.spec.run(input), {
                command: target.spec,
                flags: input.flags,
                canAsk: false,
              })
            : target.spec.run(input);
        const withCwd = run.pipe(
          Effect.provideService(RuntimeCwd, resolved.cwd),
          Effect.provideService(ConfirmationPrompt, noConfirmationPrompt),
        );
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
        const command = (suppressOutput ? streamingCommand : withRunOutput(streamingCommand)).pipe(
          Effect.provideService(Renderer, renderer),
        );
        const redactedCommand = withShellRedactionTokens(shellRedaction, command);
        const invocation = yield* makeNestedCommandInvocation(target.spec.id, {
          argv: target.kind === "tooling" ? [] : input.argv,
          args: target.kind === "tooling" ? {} : input.args,
          flags: target.kind === "tooling" ? {} : input.flags,
          ...(invocationFlagDefinitions === undefined ? {} : { flagDefinitions: invocationFlagDefinitions }),
          ...(invocationArgDefinitions === undefined ? {} : { argDefinitions: invocationArgDefinitions }),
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
          if (!suppressOutput) {
            yield* presentEventCommandResult({
              target,
              input,
              value,
              exitCode,
              redactionTokens: [...redactionTokens, ...(target.spec.redactionTokens?.(value) ?? [])],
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
      }).pipe(Effect.provide(RedactionService.layer), Effect.provide(mergedContext));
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
