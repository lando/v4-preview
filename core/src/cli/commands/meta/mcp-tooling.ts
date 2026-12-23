import { runTooling } from "@lando/engine/operations/tooling";
import { takeNamedConsent } from "@lando/landofile/tooling-input";
import { toolingInputRedactionTokens } from "@lando/landofile/tooling-input-redaction";
import type { McpRunInput } from "@lando/mcp/dispatch";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { RedactionService } from "@lando/redaction/service";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { type ToolingInputDeclaration, type ToolingInvocationInput, ToolingResult } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import type { RegisteredCommand } from "@lando/sdk/services";
import { Effect, Option, Predicate, Schema } from "effect";
import { toolingRunHelp } from "../../cli-help";
import { requireConfirmation } from "../../require-confirmation";

const namedFlags = (input: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(input) && Predicate.isObject(input.flags) ? input.flags : {};

const invocationFromMaps = (
  declaration: ToolingInputDeclaration,
  input: unknown,
  flags = namedFlags(input),
): ToolingInvocationInput => {
  const maps = Predicate.isObject(input) ? input : {};
  const args = Predicate.isObject(maps.args) ? maps.args : {};
  if (declaration.flags.length + declaration.args.length > 0) return { _tag: "NamedMaps", flags, args };
  const tail = Object.hasOwn(args, "args") ? args.args : undefined;
  if (Array.isArray(tail) && tail.every((value): value is string => typeof value === "string"))
    return {
      _tag: "NamedMaps",
      flags,
      args: Object.fromEntries(Object.entries(args).filter(([key]) => key !== "args")),
      passthroughArgv: tail,
    };
  return { _tag: "NamedMaps", flags, args };
};

export const toolingSpecFromRegistered = (
  command: Extract<RegisteredCommand, { readonly _tag: "Ready" }>,
): McpCommandSpec => {
  const declaration = command.input;
  return {
    id: command.id,
    summary: command.summary,
    ...(command.runs === undefined
      ? {}
      : {
          description: createRedactor("secrets").redactString(
            command.summary === ""
              ? toolingRunHelp(command.runs)
              : `${command.summary} ${toolingRunHelp(command.runs)}`,
          ),
        }),
    toolingInput: declaration,
    ...(command.destructive === true ? { destructive: "always" as const } : {}),
    resultSchema: ToolingResult,
    completion: (result) =>
      commandCompletionFromExitCode(Schema.decodeUnknownSync(ToolingResult)(result).exitCode),
    inputRedactionTokens: (input) =>
      toolingInputRedactionTokens([declaration], invocationFromMaps(declaration, input)),
    run: Effect.fnUntraced(function* (input: McpRunInput) {
      const { yes, flags } = yield* Effect.fromResult(
        takeNamedConsent(
          { name: command.id.replace(/^app:/u, ""), destructive: command.destructive === true },
          namedFlags(input),
        ),
      );
      const invocation = invocationFromMaps(declaration, input, flags);
      const redaction = yield* Effect.serviceOption(RedactionService);
      if (Option.isSome(redaction))
        yield* redaction.value.registerValues(toolingInputRedactionTokens([declaration], invocation));
      return yield* runTooling({
        name: command.id,
        input: invocation,
        expectedInputRevision: declaration.revision,
        // The run rereads the task, so one made destructive after listing still asks.
        confirm: (request) => requireConfirmation({ ...request, yes }),
      });
    }),
    redactionTokens: (result) =>
      Schema.decodeUnknownSync(
        Schema.Struct({ redactionTokens: Schema.optionalKey(Schema.Array(Schema.String)) }),
      )(result).redactionTokens ?? [],
  };
};
