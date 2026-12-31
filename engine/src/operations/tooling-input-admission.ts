import {
  consumedToolingInputs,
  dynamicToolingReferenceIssues,
  serviceUrlPlacementIssues,
  toolingInvocationIssues,
} from "@lando/landofile/compiled-sites";
import {
  type ToolingInputSubject,
  type UnansweredToolingInput,
  bindToolingInput,
  lowerToolingInput,
  unansweredToolingInput,
  validateToolingInputRevision,
} from "@lando/landofile/tooling-input";
import { toolingInputRedactionTokens } from "@lando/landofile/tooling-input-redaction";
import type { ToolingNormalizationSource } from "@lando/landofile/tooling-normalize";
import { normalizeToolingTask, toolingCompileResult } from "@lando/landofile/tooling-normalize";
import { RedactionService } from "@lando/redaction/service";
import { projectToolingDiagnostic } from "@lando/sdk/command-result";
import { ToolingCompileError, ToolingDisabledError, type ToolingInputError } from "@lando/sdk/errors";
import type {
  AppPlan,
  Environment,
  ParsedPendingSite,
  ToolingInputDeclaration,
  ToolingInputRevision,
  ToolingInputValues,
  ToolingInvocationInput,
  ToolingTaskShape,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Option, Result } from "effect";
import { preflightEnvironment } from "../execution/environment-preflight.ts";
import { preflightToolingServices } from "../execution/tooling-service.ts";
import { type ToolingConsent, requireToolingConsent } from "./tooling-consent.ts";

/**
 * Collects values for declared inputs that ask for one and that the invocation left out. Only a
 * caller that owns an interactive terminal supplies it, for the invocation it was asked to run:
 * events, MCP, and library calls never ask. An input it returns no value for stays omitted.
 */
export type AskMissingToolingInput = (request: {
  readonly subject: ToolingInputSubject;
  readonly unanswered: UnansweredToolingInput;
}) => Effect.Effect<ToolingInputValues, ToolingInputError>;

export const admitToolingInput = Effect.fnUntraced(function* (
  target: ToolingInputSubject & {
    readonly input: ToolingInputDeclaration;
    readonly disabled: boolean;
    readonly destructive: boolean;
    readonly summary?: string;
  },
  options: ToolingConsent & {
    readonly input?: ToolingInvocationInput;
    readonly expectedInputRevision?: ToolingInputRevision;
    readonly askMissingInput?: AskMissingToolingInput;
  },
) {
  const invocation: ToolingInvocationInput = options.input ?? { _tag: "RawArgv", argv: [] };
  const redactionTokens = toolingInputRedactionTokens([target.input], invocation);
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) yield* redaction.value.registerValues(redactionTokens);
  if (target.disabled)
    return yield* Effect.fail(
      new ToolingDisabledError({
        message: `Tooling command ${target.name} is disabled.`,
        tool: target.name,
        source: target.source ?? { path: "<tooling>", task: target.name },
        remediation: `Enable tooling command ${target.name}${target.source === undefined ? "" : ` in ${target.source.path}`} before running it.`,
      }),
    );
  yield* Effect.fromResult(validateToolingInputRevision(target, target.input, options.expectedInputRevision));
  if (options.askMissingInput === undefined) {
    const values = yield* Effect.fromResult(bindToolingInput(target, target.input, invocation));
    yield* requireToolingConsent(target, options);
    return { invocation, values, redactionTokens };
  }
  const unanswered = yield* Effect.fromResult(unansweredToolingInput(target, target.input, invocation));
  const answers =
    unanswered.flags.length + unanswered.args.length === 0
      ? { flags: {}, args: {} }
      : yield* options.askMissingInput({ subject: target, unanswered });
  // An answer is supplied input: protect a sensitive one before binding can report on it.
  const answered = toolingInputRedactionTokens([target.input], { _tag: "NamedMaps", ...answers });
  if (Option.isSome(redaction)) yield* redaction.value.registerValues(answered);
  const values = yield* Effect.fromResult(bindToolingInput(target, target.input, invocation, answers));
  yield* requireToolingConsent(target, options);
  return { invocation, values, redactionTokens: [...new Set([...redactionTokens, ...answered])] };
});

export const protectSuppliedValues = Effect.fnUntraced(function* (input: ToolingInvocationInput | undefined) {
  // Invalid declarations cannot classify inputs reliably; protect every supplied string before refusal.
  const invocation = input ?? { _tag: "RawArgv", argv: [] };
  const pending: unknown[] = [];
  switch (invocation._tag) {
    case "RawArgv":
      for (const token of invocation.argv) {
        const equals = token.indexOf("=");
        pending.push(token);
        if (token.startsWith("-") && equals >= 0) pending.push(token.slice(equals + 1));
      }
      break;
    case "NamedMaps":
      pending.push(invocation.flags, invocation.args, invocation.passthroughArgv);
      break;
    default:
      invocation satisfies never;
  }
  const seen = new WeakSet<object>();
  const tokens: string[] = [];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") tokens.push(value);
    else if (value !== null && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      pending.push(...Object.values(value));
    }
  }
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) yield* redaction.value.registerValues(tokens, { match: "whole-token" });
  return tokens;
});

export const admitToolingTask = Effect.fnUntraced(function* (
  input: ToolingConsent & {
    readonly name: string;
    readonly task: ToolingTaskShape;
    readonly plan?: AppPlan;
    readonly env?: Environment;
    readonly source: ToolingNormalizationSource & { readonly task: string };
    readonly input?: ToolingInvocationInput;
    readonly expectedInputRevision?: ToolingInputRevision;
    readonly askMissingInput?: AskMissingToolingInput;
    readonly sites?: readonly ParsedPendingSite[];
    readonly placementSites?: readonly ParsedPendingSite[];
  },
) {
  if (input.task.disabled === true) {
    yield* protectSuppliedValues(input.input);
    return yield* Effect.fail(
      new ToolingDisabledError({
        message: `Tooling command ${input.name} is disabled.`,
        tool: input.name,
        source: input.source,
        remediation: `Enable tooling command ${input.name} in ${input.source.path} before running it.`,
      }),
    );
  }
  const normalized = normalizeToolingTask(input.name, input.task, input.source);
  const sites = input.sites ?? [];
  const issues = [
    ...toolingInvocationIssues(input.task, sites),
    ...dynamicToolingReferenceIssues(input.task, sites),
    ...serviceUrlPlacementIssues(input.placementSites ?? sites),
  ];
  const [first, ...rest] = issues;
  const checked =
    Result.isFailure(normalized) || first === undefined
      ? normalized
      : toolingCompileResult(input.name, Result.fail([first, ...rest]), input.source);
  if (Result.isFailure(checked)) {
    const suppliedValues = yield* protectSuppliedValues(input.input);
    const redaction = yield* Effect.serviceOption(RedactionService);
    const redactor = Option.isSome(redaction)
      ? yield* redaction.value.forProfile("secrets")
      : createRedactor("secrets", { wholeTokenValues: suppliedValues });
    return yield* Effect.fail(new ToolingCompileError(projectToolingDiagnostic(checked.failure, redactor)));
  }
  if (input.plan) yield* preflightToolingServices(input.plan, checked.success, input.task);
  // Normalization has applied task and step overrides. Caller bindings were checked at entry.
  for (const step of checked.success.steps) yield* preflightEnvironment(step.env, input.env);
  const declaration = checked.success.input;
  const subject = { name: input.name, source: input.source };
  const { destructive, summary } = checked.success;
  const admitted = yield* admitToolingInput(
    {
      ...subject,
      input: declaration,
      disabled: false,
      destructive,
      ...(summary === undefined ? {} : { summary }),
    },
    input,
  );
  const consumed = consumedToolingInputs(input.task, sites);
  const remaining = {
    ...declaration,
    flags: declaration.flags.filter((flag) => !consumed.flags.has(flag.name)),
    args: declaration.args.filter((arg) => !consumed.args.has(arg.name)),
  };
  const argv =
    declaration.flags.length + declaration.args.length > 0
      ? yield* Effect.fromResult(lowerToolingInput(subject, remaining, admitted.values))
      : consumed.raw
        ? []
        : admitted.invocation._tag === "RawArgv"
          ? admitted.invocation.argv
          : (admitted.invocation.passthroughArgv ?? []);
  return { ...admitted, argv, declaration };
});

export type AdmittedToolingInput = Effect.Success<ReturnType<typeof admitToolingTask>>;
