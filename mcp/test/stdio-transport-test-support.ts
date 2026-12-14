import { expect } from "bun:test";
import { McpTransportError } from "@lando/sdk/errors";
import { Cause, Exit, Option } from "effect";

export const expectMcpTransportFailure = (
  exit: Exit.Exit<unknown, unknown>,
): McpTransportError | undefined => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) return undefined;
  const failure = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(failure)).toBe(true);
  if (Option.isNone(failure)) return undefined;
  expect(failure.value).toBeInstanceOf(McpTransportError);
  return failure.value instanceof McpTransportError ? failure.value : undefined;
};
