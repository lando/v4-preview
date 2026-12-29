import { CommandInputValidationError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { confirmCommand } from "../require-confirmation";
import { specArgsOf, stringFlag } from "../spec/input-coercion";

export const requireAppCommandArg = Effect.fnUntraced(function* (
  input: unknown,
  target: string,
  field: "name" | "reference",
) {
  const value = stringFlag(specArgsOf(input), field);
  if (value !== undefined && value.trim().length > 0) return value;
  return yield* new CommandInputValidationError({
    target,
    kind: "arg",
    field,
    reason: "required",
    message: `A nonempty ${field} argument is required.`,
    remediation: `Run \`lando help ${target}\` for the supported arguments.`,
  });
});

export const confirmSelectedAppMutation = (input: unknown, commandId: string) => (message: string) =>
  confirmCommand(input, { commandId, message, steps: message.split("\n") });
