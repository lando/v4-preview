import { protectSuppliedValues } from "@lando/engine/operations/tooling";
import { withCliOutputSelections } from "@lando/engine/runtime/cli-options";
import { Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { runCompiledCommand } from "./compiled-runtime";
import type { readConfigCliGlobals } from "./config-cli-globals";
import { type InvocationFailureOutput, resolveFailureOutputMode } from "./failure-output";
import type { InvocationOwner } from "./invocation-owner";
import { type InvocationHead, possiblePayloadStdout } from "./invocation-parse";
import {
  type CliOutputSelection,
  failurePayloadStdout,
  resolveInvocationSelections,
} from "./invocation-selections";

/** A non-executable owner cannot interpret its command-side selections or list result keys. */
export const refuseToolingInvocation = async (input: {
  readonly route: Extract<InvocationOwner, { readonly kind: "tooling" }>["route"];
  readonly refusal: NonNullable<Extract<InvocationOwner, { readonly kind: "tooling" }>["refusal"]>;
  readonly head: InvocationHead;
  readonly rawArgv: ReadonlyArray<string>;
  readonly context: CliInvocationContext;
  readonly configGlobals: Awaited<ReturnType<typeof readConfigCliGlobals>>;
  readonly failureOutput?: InvocationFailureOutput;
}): Promise<void> => {
  // A refused task has no declaration that proves where its payload goes.
  const payloadStdout = possiblePayloadStdout(input.rawArgv, input.head);
  // The leading selections were checked before routing; keep their normal precedence.
  const leading = await resolveInvocationSelections(
    input.head.headGlobals,
    input.context,
    input.configGlobals,
    {
      protocolStdout: false,
      commandAbsent: false,
      payloadStdout,
    },
  );
  if (leading === "handled") return;
  // Only the existing failure-output resolver may use command-side flags. It cannot
  // fail, execute a projection, or turn bare --json into a successful key listing.
  const output = resolveFailureOutputMode(input.rawArgv, input.context.env, input.failureOutput);
  const selections: CliOutputSelection = {
    ...leading,
    rendererMode: output.rendererMode,
    resultFormat: output.resultFormat,
  };
  const usePayloadStdout = await failurePayloadStdout(output.rendererMode, payloadStdout);
  await withCliOutputSelections(
    () =>
      runCompiledCommand(
        Effect.gen(function* () {
          yield* protectSuppliedValues({
            _tag: "RawArgv",
            argv: input.rawArgv.slice(input.head.commandEndIndex + 1),
          });
          return yield* Effect.fail(input.refusal);
        }),
        Layer.empty,
        () => undefined,
        {
          commandId: input.route.commandId,
          selections,
          context: input.context,
          preCommand: true,
          payloadStdout: usePayloadStdout,
        },
      ),
    {
      logLevel: selections.logLevel,
      rendererMode: selections.rendererMode,
      colorMode: selections.colorMode,
    },
  );
};
