import { Context } from "effect";

export const ResultTerminal = Context.Reference<{
  readonly isTTY: boolean;
  readonly columns: number | undefined;
  readonly noColor: boolean;
  readonly forceColor: boolean;
}>("@lando/core/ResultTerminal", {
  defaultValue: () => ({ isTTY: false, columns: undefined, noColor: false, forceColor: false }),
});
