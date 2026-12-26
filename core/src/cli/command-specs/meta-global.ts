import { type ConfigDescribeResult, ConfigDescribeResultSchema } from "@lando/engine/config-write/key-schema";
import {
  type GlobalDestroyOptions,
  type GlobalDestroyResult,
  GlobalDestroyResultSchema,
  globalDestroy,
} from "@lando/engine/operations/global-destroy";
import {
  type GlobalListResult,
  GlobalListResultSchema,
  globalList,
} from "@lando/engine/operations/global-list";
import {
  GlobalPolicyChangeResultSchema,
  globalDisable,
  globalEnable,
  globalReconcile,
} from "@lando/engine/operations/global-policy";
import {
  type GlobalRebuildResult,
  GlobalRebuildResultSchema,
  globalRebuild,
  globalRebuildTargets,
} from "@lando/engine/operations/global-rebuild";
import {
  type GlobalRestartResult,
  GlobalRestartResultSchema,
  globalRestart,
} from "@lando/engine/operations/global-restart";
import {
  type GlobalStartOptions,
  type GlobalStartResult,
  GlobalStartResultSchema,
  globalStart,
} from "@lando/engine/operations/global-start";
import {
  type GlobalStopOptions,
  type GlobalStopResult,
  GlobalStopResultSchema,
  globalStop,
} from "@lando/engine/operations/global-stop";
import { LogsAppResult } from "@lando/engine/operations/logs";
import { InfoAppResult, ProviderId, StreamFrame } from "@lando/sdk/schema";
import { Effect } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { presentConfigKeyDescription } from "../commands/config-key-render";
import { configRedactionTokens, withMaskedSelection } from "../commands/config-redaction";
import { resolveConfigSetValue } from "../commands/config-value-file";
import { panelRedactor } from "../commands/config-yaml";
import {
  type GlobalConfigOptions,
  describeGlobalConfig,
  presentGlobalConfigResult,
} from "../commands/meta/global-config";
import { type GlobalConfigResult, GlobalConfigResultSchema } from "../commands/meta/global-config-result";
import { renderGlobalDestroyResult } from "../commands/meta/global-destroy";
import {
  type GlobalInfoOptions,
  type GlobalInfoResult,
  globalInfo,
  renderGlobalInfoResult,
} from "../commands/meta/global-info";
import { renderGlobalListResult } from "../commands/meta/global-list";
import {
  type GlobalLogsResult,
  followGlobalLogs,
  globalLogs,
  renderGlobalLogsResult,
} from "../commands/meta/global-logs";
import { renderGlobalPolicyChangeResult } from "../commands/meta/global-policy";
import { globalRebuildQuestion, renderGlobalRebuildResult } from "../commands/meta/global-rebuild";
import { renderGlobalRestartResult } from "../commands/meta/global-restart";
import { renderGlobalStartResult } from "../commands/meta/global-start";
import {
  type GlobalStatusOptions,
  type GlobalStatusResult,
  GlobalStatusResultSchema,
  globalStatus,
  renderGlobalStatusResult,
} from "../commands/meta/global-status";
import { renderGlobalStopResult } from "../commands/meta/global-stop";
import { publishShutdownWarnings } from "../commands/shutdown-summary";
import { runGlobalConfig } from "../config-command-runtime";
import { maskedResultText } from "../diagnostic-report";
import { confirmCommand } from "../require-confirmation";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../spec/command-spec";
import {
  commandResultFormatAmong,
  serviceNamesFlag,
  specArgsOf,
  specFlagsOf,
  stringArrayFlag,
} from "../spec/input-coercion";
import {
  configWriteOptionsFromInput,
  logFollowFromInput,
  logLinesToStreamFrames,
  logOptionsFromInput,
  logSignalFromInput,
  logTimestampsFromInput,
  redactLogLineStreams,
} from "./shared";

export const globalPolicyOptionsFromInput = (input: unknown) => {
  const raw = specArgsOf(input).selector;
  const selectors = Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === "string")
    : typeof raw === "string"
      ? [raw]
      : [];
  const flags = specFlagsOf(input);
  return {
    selectors,
    all: flags.all === true,
    dryRun: flags["dry-run"] === true,
    ...(flags["allow-disruption"] === true ? { allowDisruption: true } : {}),
  };
};

export const globalConfigFormatFromInput = (input: unknown): "json" | "table" =>
  commandResultFormatAmong(input, ["json", "table"], "table");

export const globalConfigOptionsFromInput = (input: unknown): GlobalConfigOptions => {
  if (typeof input !== "object" || input === null) return {};
  const opts = configWriteOptionsFromInput(input, { formats: ["json", "table"], defaultFormat: "table" });
  return opts as GlobalConfigOptions;
};

export const metaGlobalConfigSpec: LandoCommandSpec<GlobalConfigResult> = {
  ...builtInMeta("meta:global:config"),
  resultSchema: GlobalConfigResultSchema,
  redactionTokens: configRedactionTokens,
  run: Effect.fnUntraced(function* (input: unknown) {
    const options = globalConfigOptionsFromInput(input);
    const resolved = yield* resolveConfigSetValue(options, {
      command: "meta:global:config",
      label: "global:config",
      subcommand: options.subcommand ?? "view",
      key: options.key,
      path: options.path,
    });
    return yield* runGlobalConfig(resolved).pipe(withMaskedSelection);
  }),
  render: (result, input, ctx) =>
    presentGlobalConfigResult(result, globalConfigFormatFromInput(input), panelRedactor(ctx)),
};

export const metaGlobalConfigDescribeSpec: LandoCommandSpec<
  ConfigDescribeResult,
  Effect.Error<ReturnType<typeof describeGlobalConfig>>,
  never
> = {
  ...builtInMeta("meta:global:config:describe"),
  resultSchema: ConfigDescribeResultSchema,
  run: (input) => describeGlobalConfig(globalConfigOptionsFromInput(input)),
  render: (result) => presentConfigKeyDescription(result, "Global Landofile"),
};

const makeGlobalConfigVerbSpec = (
  subcommand: "set" | "unset" | "edit" | "validate",
): LandoCommandSpec<GlobalConfigResult> => ({
  ...builtInMeta(`meta:global:config:${subcommand}`),
  resultSchema: GlobalConfigResultSchema,
  redactionTokens: configRedactionTokens,
  run: Effect.fnUntraced(function* (input: unknown) {
    const options = globalConfigOptionsFromInput(input);
    const resolved = yield* resolveConfigSetValue(options, {
      command: `meta:global:config:${subcommand}`,
      label: "global:config",
      subcommand,
      key: options.key,
      path: options.path,
    });
    return yield* runGlobalConfig({ ...resolved, subcommand }).pipe(withMaskedSelection);
  }),
  render: (result, input, ctx) =>
    presentGlobalConfigResult(result, globalConfigFormatFromInput(input), panelRedactor(ctx)),
});

export const metaGlobalConfigSetSpec = makeGlobalConfigVerbSpec("set");
export const metaGlobalConfigUnsetSpec = makeGlobalConfigVerbSpec("unset");
export const metaGlobalConfigEditSpec = makeGlobalConfigVerbSpec("edit");
export const metaGlobalConfigValidateSpec = makeGlobalConfigVerbSpec("validate");

export const globalDestroyOptionsFromInput = (input: unknown): GlobalDestroyOptions => {
  if (typeof input !== "object" || input === null) return {};
  const flags = specFlagsOf(input);
  return {
    volumes: flags.volumes === true,
    purge: flags.purge === true,
    ...(typeof flags.provider === "string" ? { providerId: ProviderId.make(flags.provider) } : {}),
  };
};

const globalDestroyQuestion = (deletes: { readonly volumes: boolean; readonly images: boolean }) => {
  const items = [
    "containers",
    "networks",
    ...(deletes.volumes ? ["data volumes"] : []),
    ...(deletes.images ? ["built images"] : []),
  ];
  const list = `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  return {
    message: `Delete the global Lando app's ${list}?${deletes.volumes ? "" : " Global data volumes are kept."}`,
    steps: items.map((item) => `Delete the global Lando app's ${item}.`),
  };
};

const runGlobalDestroy = Effect.fnUntraced(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const purge = flags.purge === true;
  yield* confirmCommand(input, {
    commandId: "meta:global:destroy",
    ...globalDestroyQuestion({
      volumes: purge || flags.volumes === true,
      images: purge,
    }),
  });
  return yield* globalDestroy(globalDestroyOptionsFromInput(input)).pipe(Effect.tap(publishShutdownWarnings));
});

export const metaGlobalDestroySpec = {
  ...builtInMeta("meta:global:destroy"),
  resultSchema: GlobalDestroyResultSchema,
  run: runGlobalDestroy,
  render: (result, _input, ctx) => renderGlobalDestroyResult(result, ctx),
} satisfies LandoCommandSpec<GlobalDestroyResult>;

export const metaGlobalDisableSpec: LandoCommandSpec<typeof GlobalPolicyChangeResultSchema.Type> = {
  ...builtInMeta("meta:global:disable"),
  resultSchema: GlobalPolicyChangeResultSchema,
  run: (input) => globalDisable(globalPolicyOptionsFromInput(input)),
  render: (result, _input, ctx) => renderGlobalPolicyChangeResult(result, ctx),
};

export const metaGlobalEnableSpec: LandoCommandSpec<typeof GlobalPolicyChangeResultSchema.Type> = {
  ...builtInMeta("meta:global:enable"),
  resultSchema: GlobalPolicyChangeResultSchema,
  run: (input) => globalEnable(globalPolicyOptionsFromInput(input)),
  render: (result, _input, ctx) => renderGlobalPolicyChangeResult(result, ctx),
};

export const globalInfoOptionsFromInput = (input: unknown): GlobalInfoOptions => {
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return services.length === 0 ? {} : { services };
};

export const metaGlobalInfoSpec: LandoCommandSpec<GlobalInfoResult> = {
  ...builtInMeta("meta:global:info"),
  resultSchema: InfoAppResult,
  run: (input) => globalInfo(globalInfoOptionsFromInput(input)),
  render: (_result, _input, ctx) => maskedResultText(renderGlobalInfoResult, ctx),
};

export const metaGlobalListSpec: LandoCommandSpec<GlobalListResult> = {
  ...builtInMeta("meta:global:list"),
  resultSchema: GlobalListResultSchema,
  run: () => globalList(),
  render: (result, _input, ctx) => renderGlobalListResult(result, ctx),
};

export interface GlobalLogsFlags {
  readonly service?: ReadonlyArray<string>;
  readonly follow?: boolean;
  readonly timestamps?: boolean;
  readonly tail?: number;
  readonly since?: string;
}

export const globalLogsOptionsFromInput = (input: unknown): Parameters<typeof globalLogs>[0] =>
  logOptionsFromInput(input);

export const globalLogsFollowFromInput = (input: unknown): boolean => logFollowFromInput(input);

export const globalLogsSpec: LandoCommandSpec<GlobalLogsResult> = {
  ...builtInMeta("meta:global:logs"),
  resultSchema: LogsAppResult,
  streaming: StreamFrame,
  streamingMode: (input) => (globalLogsFollowFromInput(input) ? "live" : undefined),
  run: (input) => {
    const options = globalLogsOptionsFromInput(input);
    if (!globalLogsFollowFromInput(input))
      return globalLogs(options).pipe(Effect.flatMap(redactLogLineStreams));
    const signal = logSignalFromInput(input);
    return followGlobalLogs({
      ...options,
      follow: true,
      timestamps: logTimestampsFromInput(input),
      ...(signal === undefined ? {} : { signal }),
    });
  },
  streamFrames: logLinesToStreamFrames,
  render: (result, input) => renderGlobalLogsResult(result, { timestamps: logTimestampsFromInput(input) }),
};

export const metaGlobalRebuildSpec: LandoCommandSpec<GlobalRebuildResult> = {
  ...builtInMeta("meta:global:rebuild"),
  resultSchema: GlobalRebuildResultSchema,
  run: Effect.fn("GlobalRebuildCommand.run")(function* (input: unknown) {
    const signal = extractSpecAbortSignal(input);
    if (specFlagsOf(input).yes !== true) {
      const services = yield* globalRebuildTargets();
      if (services.length > 0)
        yield* confirmCommand(input, {
          commandId: "meta:global:rebuild",
          ...globalRebuildQuestion(services),
        });
    }
    return yield* globalRebuild(signal === undefined ? {} : { signal });
  }),
  render: (result, _input, ctx) => renderGlobalRebuildResult(result, ctx),
};

export const metaGlobalReconcileSpec: LandoCommandSpec<typeof GlobalPolicyChangeResultSchema.Type> = {
  ...builtInMeta("meta:global:reconcile"),
  resultSchema: GlobalPolicyChangeResultSchema,
  run: (input) =>
    globalReconcile({
      dryRun: specFlagsOf(input)["dry-run"] === true,
      allowDisruption: specFlagsOf(input)["allow-disruption"] === true,
    }),
  render: (result, _input, ctx) => renderGlobalPolicyChangeResult(result, ctx),
};

export const metaGlobalRestartSpec: LandoCommandSpec<GlobalRestartResult> = {
  ...builtInMeta("meta:global:restart"),
  resultSchema: GlobalRestartResultSchema,
  run: (input) => {
    const signal = extractSpecAbortSignal(input);
    return globalRestart(signal === undefined ? {} : { signal });
  },
  render: (result, _input, ctx) => renderGlobalRestartResult(result, ctx),
};

export const globalStartOptionsFromInput = (input: unknown): GlobalStartOptions => {
  const signal = extractSpecAbortSignal(input);
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return {
    ...(services.length === 0 ? {} : { services }),
    ...(signal === undefined ? {} : { signal }),
  };
};

export const metaGlobalStartSpec: LandoCommandSpec<GlobalStartResult> = {
  ...builtInMeta("meta:global:start"),
  resultSchema: GlobalStartResultSchema,
  run: (input) => globalStart(globalStartOptionsFromInput(input)),
  render: (result, _input, ctx) => renderGlobalStartResult(result, ctx),
};

export const globalStatusFormatFromInput = (input: unknown): "json" | "table" =>
  commandResultFormatAmong(input, ["json", "table"], "table");

export const globalStatusOptionsFromInput = (input: unknown): GlobalStatusOptions => {
  if (typeof input !== "object" || input === null) return {};
  const flags = specFlagsOf(input);
  const services = serviceNamesFlag(flags);
  return services.length === 0 ? {} : { services };
};

export const metaGlobalStatusSpec: LandoCommandSpec<GlobalStatusResult> = {
  ...builtInMeta("meta:global:status"),
  resultSchema: GlobalStatusResultSchema,
  run: (input) => globalStatus(globalStatusOptionsFromInput(input)),
  render: (result, input, ctx) => renderGlobalStatusResult(result, globalStatusFormatFromInput(input), ctx),
};

export const globalStopOptionsFromInput = (input: unknown): GlobalStopOptions => {
  const services = stringArrayFlag(specFlagsOf(input), "service");
  return services.length === 0 ? {} : { services };
};

export const metaGlobalStopSpec = {
  ...builtInMeta("meta:global:stop"),
  resultSchema: GlobalStopResultSchema,
  run: (input) => globalStop(globalStopOptionsFromInput(input)).pipe(Effect.tap(publishShutdownWarnings)),
  render: (result, _input, ctx) => renderGlobalStopResult(result, ctx),
} satisfies LandoCommandSpec<GlobalStopResult>;
