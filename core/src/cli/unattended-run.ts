import { Renderer } from "@lando/sdk/services";
import { Effect, Option, Predicate } from "effect";
import { isCi } from "../interaction/interactive-driver";
import { CliInvocation } from "../runtime/invocation-context";
import type { ResultFormat } from "./format-flags";
import { isMachineResultFormat } from "./format-flags";
import { commandResultFormat } from "./spec/input-coercion";

/** The one rule for a CLI run nobody watches even when it has a terminal: machine output or CI. */
export const isUnattendedOutput = Effect.fnUntraced(function* (resultFormat: ResultFormat) {
  const renderer = yield* Effect.serviceOption(Renderer);
  return (
    isMachineResultFormat(resultFormat) ||
    (Option.isSome(renderer) && renderer.value.id === "json") ||
    isCi((yield* CliInvocation).env)
  );
});

/**
 * Whether a built-in's input came from such a run. Other hosts, such as MCP, decide for themselves
 * whether they can ask.
 */
export const isUnattendedRun = (input: unknown) =>
  Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli"
    ? isUnattendedOutput(commandResultFormat(input))
    : Effect.succeed(false);
