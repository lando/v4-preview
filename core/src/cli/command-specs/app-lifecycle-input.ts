import { infoAppWithObservations } from "@lando/engine/operations/info";
import { CommandInputValidationError } from "@lando/sdk/errors";
import type { StartAppResult } from "@lando/sdk/schema";
import { type Effect, Result } from "effect";
import {
  type BuiltInPreparedExecution,
  type CompiledCommandInput,
  type LandoCommandSpec,
  extractSpecAbortSignal,
} from "../spec/command-spec";
import { isMachineResultFormat } from "../spec/format-capabilities";
import { booleanFlag, serviceNamesFlag, specFlagsOf } from "../spec/input-coercion";

/** Options shared by start, restart, and rebuild. */
export const activationOptionsFromInput = (input: unknown) => {
  const signal = extractSpecAbortSignal(input);
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return {
    ...(booleanFlag(flags, "no-snapshot") ? { noSnapshot: true as const } : {}),
    ...(services.length === 0 ? {} : { services }),
    ...(signal === undefined ? {} : { signal }),
  };
};

const prepareWebExecution =
  <A, E, R>(
    target: "app:start" | "app:info",
    report: (
      input: CompiledCommandInput,
      selected: boolean,
    ) => Promise<Required<Pick<BuiltInPreparedExecution<A, E, R>, "operation" | "finish">>>,
  ): NonNullable<LandoCommandSpec<A, E, R>["prepareExecution"]> =>
  async ({ input, selections, hostProxy }) => {
    if (!booleanFlag(input.flags, "web")) return Result.succeed({});
    if (
      hostProxy !== undefined ||
      selections.rendererMode === "json" ||
      isMachineResultFormat(selections.resultFormat)
    )
      return Result.fail(
        new CommandInputValidationError({
          target,
          field: "web",
          kind: "flag",
          reason: "conflict",
          message: "--web requires human-readable output on the host.",
          remediation: "Omit --web or run the command on the host with --format=text --renderer=plain.",
        }),
      );
    return Result.succeed(await report(input, serviceNamesFlag(input.flags).length > 0));
  };

export const prepareWebStart = <E, R>(run: (input: unknown) => Effect.Effect<StartAppResult, E, R>) =>
  prepareWebExecution("app:start", async (input, selected) => {
    const { reportStart } = await import("../web-reporting");
    return reportStart(run(input), selected);
  });

export const prepareWebInfo = (options: (input: unknown) => Parameters<typeof infoAppWithObservations>[0]) =>
  prepareWebExecution("app:info", async (input, selected) => {
    const { reportInfo } = await import("../web-reporting");
    return reportInfo(infoAppWithObservations(options(input)), selected);
  });
