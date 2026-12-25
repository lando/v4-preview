import { LogsAppResult } from "@lando/engine/operations/logs";
import { scratchForkSourceLayer } from "@lando/engine/scratch-app/fork-source";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { StreamFrame } from "@lando/sdk/schema";
import type { ScratchGcReport, ScratchHandle } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import {
  ScratchGcReportResultSchema,
  ScratchHandleResultSchema,
  type ScratchInfoResult,
  ScratchInfoResultSchema,
  type ScratchListResult,
  ScratchListResultSchema,
  type ScratchStartResult,
  ScratchStartResultSchema,
  classifyScratchStart,
  followScratchLogs,
  renderScratchDestroyResult,
  renderScratchGcReport,
  renderScratchInfoResult,
  renderScratchListResult,
  renderScratchLogsResult,
  renderScratchStartResult,
  renderScratchStopResult,
  scratchDestroy,
  scratchGc,
  scratchIdFromInput,
  scratchInfo,
  scratchList,
  scratchListFormatFromInput,
  scratchLogs,
  scratchStart,
  scratchStartOptionsFromInput,
  scratchStartWithSource,
  scratchStop,
} from "../commands/scratch";
import {
  type ScratchRunError,
  type ScratchRunResult,
  ScratchRunResultSchema,
  type ScratchRunServices,
  scratchRun,
  scratchRunOptionsFromInput,
  scratchRunRedactionTokens,
} from "../commands/scratch-run";
import { resolveCliExecHostIo, resolveCliToolingStdinMode, toolingHostStdin } from "../exec-host-io";
import { isMachineResultFormat } from "../format-flags";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, commandResultFormat, specFlagsOf } from "../spec/input-coercion";
import { execInputUsesCliHostIo } from "./app-exec";
import {
  logFollowFromInput,
  logLinesToStreamFrames,
  logOptionsFromInput,
  logSignalFromInput,
  logTimestampsFromInput,
  redactLogLineStreams,
} from "./shared";

export const keepVolumesFromInput = (input: unknown): boolean =>
  booleanFlag(specFlagsOf(input), "keep-volumes");

export const appsScratchDestroySpec: LandoCommandSpec<ScratchHandle> = {
  ...builtInMeta("apps:scratch:destroy"),
  resultSchema: ScratchHandleResultSchema,
  run: (input) => scratchDestroy(scratchIdFromInput(input), { keepVolumes: keepVolumesFromInput(input) }),
  render: (result, _input, ctx) => renderScratchDestroyResult(result, ctx),
};

export const pruneFromInput = (input: unknown): boolean => booleanFlag(specFlagsOf(input), "prune");

export const appsScratchGcSpec: LandoCommandSpec<ScratchGcReport> = {
  ...builtInMeta("apps:scratch:gc"),
  resultSchema: ScratchGcReportResultSchema,
  run: (input) => scratchGc({ prune: pruneFromInput(input) }),
  render: (result, _input, ctx) => renderScratchGcReport(result, ctx),
};

export const appsScratchInfoSpec: LandoCommandSpec<ScratchInfoResult> = {
  ...builtInMeta("apps:scratch:info"),
  resultSchema: ScratchInfoResultSchema,
  run: (input) => scratchInfo(scratchIdFromInput(input)),
  render: (result, input, ctx) => renderScratchInfoResult(result, scratchListFormatFromInput(input), ctx),
};

export const appsScratchListSpec: LandoCommandSpec<ScratchListResult> = {
  ...builtInMeta("apps:scratch:list"),
  resultSchema: ScratchListResultSchema,
  run: () => scratchList(),
  render: (result, input, ctx) => renderScratchListResult(result, scratchListFormatFromInput(input), ctx),
};

export const scratchLogsOptionsFromInput = (input: unknown): Parameters<typeof scratchLogs>[1] =>
  logOptionsFromInput(input);

export const scratchLogsFollowFromInput = (input: unknown): boolean => logFollowFromInput(input);

export const appsScratchLogsSpec: LandoCommandSpec<LogsAppResult> = {
  ...builtInMeta("apps:scratch:logs"),
  resultSchema: LogsAppResult,
  streaming: StreamFrame,
  streamingMode: (input) => (scratchLogsFollowFromInput(input) ? "live" : undefined),
  run: (input) => {
    const options = scratchLogsOptionsFromInput(input);
    if (!scratchLogsFollowFromInput(input))
      return scratchLogs(scratchIdFromInput(input), options).pipe(Effect.flatMap(redactLogLineStreams));
    const signal = logSignalFromInput(input);
    return followScratchLogs(scratchIdFromInput(input), {
      ...options,
      follow: true,
      timestamps: logTimestampsFromInput(input),
      ...(signal === undefined ? {} : { signal }),
    });
  },
  streamFrames: logLinesToStreamFrames,
  render: (result, input) => renderScratchLogsResult(result, { timestamps: logTimestampsFromInput(input) }),
};

export const appsScratchRunSpec: LandoCommandSpec<ScratchRunResult, ScratchRunError, ScratchRunServices> = {
  ...builtInMeta("apps:scratch:run"),
  resultSchema: ScratchRunResultSchema,
  streaming: StreamFrame,
  streamingMode: "live",
  quietInterruption: true,
  run: Effect.fn("ScratchRunCommand.run")(function* (input: unknown) {
    const options = scratchRunOptionsFromInput(input);
    if (!execInputUsesCliHostIo(input) || options.nonInteractive === true) return yield* scratchRun(options);
    const invocation = yield* CliInvocation;
    const machineFormat = isMachineResultFormat(commandResultFormat(input));
    const rendererMode =
      typeof input === "object" && input !== null && "rendererMode" in input ? input.rendererMode : undefined;
    const mode = resolveCliToolingStdinMode(
      invocation,
      !machineFormat && rendererMode !== "json",
      toolingHostStdin,
    );
    const hostIo =
      mode === "none"
        ? {}
        : resolveCliExecHostIo({
            invocation,
            base: {
              ...(options.signal === undefined ? {} : { signal: options.signal }),
              command: options.command,
            },
            machine: false,
            interactive: mode === "keyboard",
            ttyRequested: mode === "keyboard",
          }).options;
    return yield* scratchRun({ ...options, ...hostIo, hostIo: "cli", machineFormat });
  }),
  redactionTokens: (value) => scratchRunRedactionTokens(value),
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
};

export const appsScratchStartSpec: LandoCommandSpec<ScratchStartResult> = {
  ...builtInMeta("apps:scratch:start"),
  resultSchema: ScratchStartResultSchema,
  run: (input) => scratchStart(scratchStartOptionsFromInput(input)),
  render: (result, _input, ctx) => renderScratchStartResult(result, ctx),
  prepareExecution: ({ input, context, hostProxy }) => {
    if (hostProxy !== undefined || !("source" in input.flags)) return Result.succeed({});
    const options = scratchStartOptionsFromInput(input);
    return Result.map(classifyScratchStart(options), (source) => {
      const layers =
        source.kind === "fork"
          ? [scratchForkSourceLayer(context.cwd, source, options.noLocalOverrides === true)]
          : [];
      return { operation: scratchStartWithSource(options, source), layers };
    });
  },
};

export const appsScratchStopSpec: LandoCommandSpec<ScratchHandle> = {
  ...builtInMeta("apps:scratch:stop"),
  resultSchema: ScratchHandleResultSchema,
  run: (input) => scratchStop(scratchIdFromInput(input)),
  render: (result, _input, ctx) => renderScratchStopResult(result, ctx),
};
