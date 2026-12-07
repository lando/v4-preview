import type { ColorMode } from "@lando/sdk/schema";
import { Context } from "effect";

export const ResultTerminal = Context.Reference<{
  readonly isTTY: boolean;
  readonly columns: number | undefined;
  readonly colorMode: ColorMode;
}>("@lando/core/ResultTerminal", {
  defaultValue: () => ({ isTTY: false, columns: undefined, colorMode: "auto" }),
});
