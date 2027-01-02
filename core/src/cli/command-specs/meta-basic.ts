import { bundledPluginModules } from "@lando/engine/composition";
import { configRootFailure } from "@lando/engine/config/roots";
import { makePrepareUninstallCleanup, providerPurgeHooks } from "@lando/engine/install/uninstall-discovery";
import {
  type ConfigResult,
  ConfigResultSchema,
  type MetaConfigOptions,
  runConfig,
} from "@lando/engine/operations/config";
import { SnapshotForgetResult, forgetSnapshot } from "@lando/engine/operations/snapshot-forget";
import { SnapshotGcReportResultSchema, snapshotGc } from "@lando/engine/operations/snapshot-gc";
import {
  type SourceGcReport,
  SourceGcReportResultSchema,
  sourceCacheGc,
} from "@lando/engine/operations/source-cache-gc";
import {
  type UninstallOptions,
  type UninstallResult,
  UninstallResultSchema,
  uninstall,
} from "@lando/engine/operations/uninstall";
import {
  type UpdateOptions,
  type UpdateResult,
  UpdateResultSchema,
  rollbackUpdate,
  update,
} from "@lando/engine/operations/update";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { makeHostMaintenanceRegistryLayer } from "@lando/engine/runtime/host-maintenance";
import * as HostPrivilegeService from "@lando/engine/services/privilege";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeLandoPaths } from "@lando/paths";
import { PathEnvironmentError } from "@lando/paths/executable";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import {
  CommandInputValidationError,
  type ConfigError,
  DataTransferError,
  MalformedCliFlagValueError,
} from "@lando/sdk/errors";
import type { SnapshotGcReport } from "@lando/sdk/services";
import {
  type UiField,
  type UiRow,
  type UiSection,
  type UiTone,
  uiDocument,
  uiRows,
  uiSection,
  worstUiTone,
} from "@lando/sdk/ui";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Predicate, Result, Schema } from "effect";
import * as InteractionServiceLayer from "../../interaction/service";
import { createDefaultEditorRunner } from "../../recipes/prompts/editor-command";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationContext,
} from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { suspendCommandProgress } from "../command-progress";
import {
  type MetaBunResult,
  MetaBunResultSchema,
  type MetaXResult,
  MetaXResultSchema,
  metaBun,
  metaX,
  renderMetaBunResult,
  renderMetaXResult,
} from "../commands/bun";
import { presentConfigResult } from "../commands/config";
import { configRedactionTokens, withMaskedSelection } from "../commands/config-redaction";
import { normalizeShellenvShell, renderShellenv, shellenvDataRoot } from "../commands/shellenv";
import {
  renderSnapshotForget,
  renderSnapshotGcReport,
  snapshotForgetDescription,
  snapshotPruneQuestion,
} from "../commands/snapshots-gc";
import { renderSourceGcReport } from "../commands/sources-gc";
import { renderUninstallResult } from "../commands/uninstall";
import { makePluginUpdateRunner } from "../commands/update-plugins";
import { type VersionResult, VersionResultSchema, version } from "../commands/version";
import { renderCompletionScript } from "../completion/adapters";
import { COMPLETION_SHELL_ARGUMENTS, completionShell } from "../completion/shells";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { confirmCommand } from "../require-confirmation";
import { extractSpecParsedArgv } from "../spec/command-boundary";
import { EmptyResultSchema, type LandoCommandSpec, notImplementedErrorForMeta } from "../spec/command-spec";
import { booleanFlag, specArgsOf, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { configWriteOptionsFromInput, resolveConfigWriteOptions, validateConfigInput } from "./shared";

const extractRawArgv = (input: unknown): ReadonlyArray<string> => {
  if (typeof input !== "object" || input === null || !("argv" in input)) return [];
  const argv = (input as { argv: unknown }).argv;
  return Array.isArray(argv) ? (argv.filter((v) => typeof v === "string") as ReadonlyArray<string>) : [];
};

export const metaBunSpec: LandoCommandSpec<MetaBunResult> = {
  ...builtInMeta("meta:bun"),
  resultSchema: MetaBunResultSchema,
  run: Effect.fn("BunCommand.run")(function* (input: unknown) {
    return yield* metaBun({ argv: extractRawArgv(input) });
  }),
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result) => renderMetaBunResult(result),
};

export const metaConfigOptionsFromInput = (
  input: unknown,
  context: CliInvocationContext = processInvocationContext(),
): MetaConfigOptions => {
  if (typeof input !== "object" || input === null) return {};
  const parsed = configWriteOptionsFromInput(input, { formats: ["json", "yaml", "table"] });
  const source = stringFlag(specFlagsOf(input), "source");
  const opts = {
    ...parsed,
    cwd: context.cwd,
    ...(source === "raw" || source === "resolved" ? { source } : {}),
    editorRunner:
      parsed.editor === undefined
        ? createDefaultEditorRunner({ env: context.env })
        : createDefaultEditorRunner({
            env: { ...context.env, EDITOR: parsed.editor, VISUAL: parsed.editor },
          }),
  };
  return opts as MetaConfigOptions;
};

export const metaConfigSpec: LandoCommandSpec<ConfigResult> = withMaskedSelection<ConfigResult>({
  ...builtInMeta("meta:config"),
  resultSchema: ConfigResultSchema,
  validateInput: (input) => validateConfigInput("meta:config", input),
  redactionTokens: configRedactionTokens,
  run: Effect.fn("ConfigCommand.run")(function* (input: unknown) {
    const options = metaConfigOptionsFromInput(input, yield* CliInvocation);
    const resolved = yield* resolveConfigWriteOptions(input, options, {
      command: "meta:config",
      label: "config",
    });
    const result = yield* runConfig(resolved);
    // A view carries host-event tokens from the operation; merge the name-based document tokens
    // a view without them would compute, so neither set displaces the other. A get needs no
    // merge here: the masked selection attaches the document tokens and the boundary adds the
    // host-event set beside them.
    if (!("config" in result) && !("raw" in result)) return result;
    const attached =
      "eventCommandRedactionTokens" in result ? (result.eventCommandRedactionTokens ?? []) : [];
    return {
      ...result,
      redactionTokens: [
        ...new Set([
          ...attached,
          ...configRedactionTokens({ ...result, eventCommandRedactionTokens: undefined }),
        ]),
      ],
    };
  }),
  render: (result) => presentConfigResult(result),
});

const metaEventsFollowMeta = builtInMeta("meta:events:follow");

export const metaEventsFollowSpec: LandoCommandSpec<object> = {
  ...metaEventsFollowMeta,
  resultSchema: EmptyResultSchema,
  buildRuntime: () => Layer.empty,
  run: () => Effect.fail(notImplementedErrorForMeta(metaEventsFollowMeta)),
};

const completionSpecMeta = builtInMeta("meta:completion");

export const completionSpec: LandoCommandSpec<string, CommandInputValidationError, never> = {
  ...completionSpecMeta,
  resultSchema: Schema.String,
  buildRuntime: () => Layer.empty,
  run: Effect.fn("CompletionCommand.run")(function* (input: unknown) {
    const { env } = yield* CliInvocation;
    const shell = completionShell(stringFlag(specArgsOf(input), "shell"), process.platform, env);
    if (shell !== undefined) return renderCompletionScript(shell);
    return yield* new CommandInputValidationError({
      message: "Lando has no completion script for your $SHELL.",
      target: completionSpecMeta.id,
      field: "shell",
      kind: "arg",
      reason: "required",
      remediation: `Name a supported shell, such as \`lando completion bash\`: ${COMPLETION_SHELL_ARGUMENTS.join(", ")}.`,
    });
  }),
  render: (result) => result,
};

export const shellenvShellFromInput = (input: unknown, env?: NodeJS.ProcessEnv) =>
  normalizeShellenvShell(stringFlag(specFlagsOf(input), "shell"), env);

export const shellenvSpec: LandoCommandSpec<string, PathEnvironmentError | ConfigError, never> = {
  ...builtInMeta("meta:shellenv"),
  resultSchema: Schema.String,
  buildRuntime: () => Layer.empty,
  run: (input) =>
    Effect.flatMap(CliInvocation, (invocation) =>
      Effect.try({
        try: () =>
          renderShellenv(shellenvShellFromInput(input, invocation.env), shellenvDataRoot(invocation)),
        catch: (error) => {
          if (error instanceof PathEnvironmentError) return error;
          return configRootFailure(error);
        },
      }),
    ),
  render: (result) => (typeof result === "string" ? result : undefined),
};

const forgetId = "meta:snapshots:forget";
export const metaSnapshotsForgetSpec = {
  ...builtInMeta(forgetId),
  resultSchema: SnapshotForgetResult,
  run: Effect.fn("SnapshotsForgetCommand.run")(function* (input: unknown) {
    const flags = specFlagsOf(input);
    const id = stringFlag(specArgsOf(input), "id");
    const store = stringFlag(flags, "store");
    if (!id || !store)
      return yield* new CommandInputValidationError({
        target: forgetId,
        kind: !id ? "arg" : "flag",
        field: !id ? "id" : "store",
        reason: "required",
        message: "An exact snapshot ID and store are required.",
        remediation: "Run lando snapshots:forget ID --store STORE --dry-run in the owning app.",
      });
    return yield* Effect.scoped(
      forgetSnapshot({ id, store, dryRun: booleanFlag(flags, "dry-run") }, (preview) => {
        const steps = snapshotForgetDescription(preview);
        return confirmCommand(input, {
          commandId: forgetId,
          message: [...steps, "Forget only this record?"].join("\n"),
          steps,
        });
      }),
    );
  }),
  render: (result, _input, ctx) => renderSnapshotForget(result, ctx),
} satisfies LandoCommandSpec<SnapshotForgetResult>;

export const snapshotGcOptionsFromInput = (input: unknown) => ({
  prune: booleanFlag(specFlagsOf(input), "prune"),
});

/** Doctor reads failed providers from the report; the command exits nonzero so scripts notice. */
export const failOnFailedProvider = (report: SnapshotGcReport) => {
  const failed = report.providers.filter((provider) => provider.status === "failed");
  if (failed.length === 0) return Effect.succeed(report);
  const reasons = failed.map((provider) => `${provider.provider}: ${provider.error ?? "unknown error"}`);
  return Effect.fail(
    new DataTransferError({
      operation: "snapshotGc",
      message: `Could not ${report.prune ? "clean" : "check"} snapshot images on ${reasons.join("; ")}.${
        report.prune
          ? ` Removed ${report.removedCount} of ${report.totalCount} orphaned snapshot images.`
          : ""
      }`,
      remediation: "Fix the provider error, check it with lando doctor, then rerun lando snapshots:gc.",
    }),
  );
};

export const metaSnapshotsGcSpec: LandoCommandSpec<SnapshotGcReport> = {
  ...builtInMeta("meta:snapshots:gc"),
  resultSchema: SnapshotGcReportResultSchema,
  run: (input) =>
    snapshotGc({
      ...snapshotGcOptionsFromInput(input),
      ...(booleanFlag(specFlagsOf(input), "yes")
        ? {}
        : {
            confirmPrune: (report) =>
              confirmCommand(input, { commandId: "meta:snapshots:gc", ...snapshotPruneQuestion(report) }),
          }),
    }).pipe(Effect.flatMap(failOnFailedProvider)),
  render: (result, _input, ctx) => renderSnapshotGcReport(result, ctx),
};

export const sourceGcOptionsFromInput = (
  input: unknown,
): {
  readonly prune: boolean;
  readonly olderThanDays: number;
} => {
  const flags = specFlagsOf(input);
  const raw = flags["older-than"];
  const olderThanDays = typeof raw === "number" ? raw : 30;
  return {
    prune: booleanFlag(flags, "prune"),
    olderThanDays,
  };
};

/** Exit nonzero so scripts notice partial GC failures. */
export const failOnFailedEntries = (report: SourceGcReport) => {
  if (report.totals.failed <= 0) return Effect.succeed(report);
  const failures = [...report.entries, ...report.leftovers]
    .filter((row) => row.outcome === "failed")
    .map((row) => `${row.kind}/${row.id}: ${row.reason ?? "Cache operation failed."}`)
    .join("; ");
  return Effect.fail(
    new DataTransferError({
      operation: "sourceCacheGc",
      message: `Could not ${report.prune ? "clean" : "check"} the source cache: ${report.totals.failed} entr${
        report.totals.failed === 1 ? "y" : "ies"
      } failed.${report.prune ? ` Removed ${report.totals.removed} before the failure.` : ""} ${failures}`,
      remediation: "Fix the reported cache errors, then rerun lando sources:gc.",
    }),
  );
};

export const metaSourcesGcSpec: LandoCommandSpec<SourceGcReport> = {
  ...builtInMeta("meta:sources:gc"),
  resultSchema: SourceGcReportResultSchema,
  run: (input) => {
    const options = sourceGcOptionsFromInput(input);
    if (options.olderThanDays < 0) {
      return Effect.fail(
        new MalformedCliFlagValueError({
          message: `--older-than has a malformed value: ${String(options.olderThanDays)}.`,
          flag: "older-than",
          issue: "invalid_integer",
          remediation: "Pass a non-negative whole number of days, e.g. --older-than=30.",
        }),
      );
    }
    return sourceCacheGc(options).pipe(Effect.flatMap(failOnFailedEntries));
  },
  render: (result, _input, ctx) => renderSourceGcReport(result, ctx),
};

export const uninstallOptionsFromInput = (
  input: unknown,
  prepareResourceCleanup?: UninstallOptions["prepareResourceCleanup"],
): UninstallOptions => {
  if (typeof input !== "object" || input === null) return {};
  const flags = specFlagsOf(input);
  const extra = input as {
    readonly _userDataRoot?: unknown;
    readonly _userCacheRoot?: unknown;
    readonly _userConfRoot?: unknown;
    readonly _exists?: unknown;
    readonly _remove?: unknown;
    readonly _readManagedProviderMachine?: unknown;
    readonly _teardownProviderMachines?: unknown;
    readonly _reportFallbackDir?: unknown;
    readonly _listDiscoveredApps?: unknown;
    readonly _cleanupDiscoveredApps?: unknown;
    readonly _shellProfilePath?: unknown;
    readonly _elevate?: unknown;
    readonly _readText?: unknown;
    readonly _writeText?: unknown;
    readonly _terminateRuntimeBinProcesses?: unknown;
  };
  const purge = booleanFlag(flags, "purge");
  const undo = stringArrayFlag(flags, "undo");
  const forgetEngines = stringArrayFlag(flags, "forget-engine");
  const hasInjectedDiscovery = typeof extra._listDiscoveredApps === "function";
  return {
    dryRun: booleanFlag(flags, "dry-run"),
    yes: booleanFlag(flags, "yes"),
    keepData: booleanFlag(flags, "keep-data") && !purge,
    purge,
    ...(undo.length === 0 ? {} : { undo }),
    ...(forgetEngines.length === 0 ? {} : { forgetEngines }),
    ...(hasInjectedDiscovery
      ? {
          listDiscoveredApps: extra._listDiscoveredApps as NonNullable<
            UninstallOptions["listDiscoveredApps"]
          >,
        }
      : prepareResourceCleanup === undefined
        ? {}
        : { prepareResourceCleanup }),
    ...(typeof extra._cleanupDiscoveredApps === "function"
      ? {
          cleanupDiscoveredApps: extra._cleanupDiscoveredApps as NonNullable<
            UninstallOptions["cleanupDiscoveredApps"]
          >,
        }
      : {}),
    ...(typeof extra._userDataRoot === "string" ? { userDataRoot: extra._userDataRoot } : {}),
    ...(typeof extra._userCacheRoot === "string" ? { userCacheRoot: extra._userCacheRoot } : {}),
    ...(typeof extra._userConfRoot === "string" ? { userConfRoot: extra._userConfRoot } : {}),
    ...(typeof extra._exists === "function" ? { exists: extra._exists as (path: string) => boolean } : {}),
    ...(typeof extra._remove === "function"
      ? { remove: extra._remove as (path: string) => Promise<void> }
      : {}),
    ...(typeof extra._readManagedProviderMachine === "function"
      ? {
          readManagedProviderMachine: extra._readManagedProviderMachine as NonNullable<
            UninstallOptions["readManagedProviderMachine"]
          >,
        }
      : {}),
    ...(typeof extra._teardownProviderMachines === "function"
      ? {
          teardownProviderMachines: extra._teardownProviderMachines as NonNullable<
            UninstallOptions["teardownProviderMachines"]
          >,
        }
      : {}),
    ...(typeof extra._reportFallbackDir === "string" ? { reportFallbackDir: extra._reportFallbackDir } : {}),
    ...(typeof extra._shellProfilePath === "string" ? { shellProfilePath: extra._shellProfilePath } : {}),
    ...(typeof extra._elevate === "function"
      ? { elevate: extra._elevate as NonNullable<UninstallOptions["elevate"]> }
      : {}),
    ...(typeof extra._readText === "function"
      ? { readText: extra._readText as (path: string) => string }
      : {}),
    ...(typeof extra._writeText === "function"
      ? { writeText: extra._writeText as (path: string, content: string) => Promise<void> | void }
      : {}),
    ...(typeof extra._terminateRuntimeBinProcesses === "function"
      ? {
          terminateRuntimeBinProcesses: extra._terminateRuntimeBinProcesses as NonNullable<
            UninstallOptions["terminateRuntimeBinProcesses"]
          >,
        }
      : {}),
  };
};

export const metaUninstallSpec: LandoCommandSpec<UninstallResult, unknown, PrivateFileAccessService> = {
  ...builtInMeta("meta:uninstall"),
  resultSchema: UninstallResultSchema,
  run: (input) => uninstall(uninstallOptionsFromInput(input)),
  completion: (result) =>
    result.refused || result.failed ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 },
  render: (result, _input, ctx) => renderUninstallResult(result, ctx),
  prepareExecution: ({ input, context }) => {
    const modules = bundledPluginModules();
    const prepare = makePrepareUninstallCleanup(providerPurgeHooks(modules), undefined, undefined, {
      hostEnv: context.env,
    });
    return Result.succeed({
      operation: uninstall(
        { ...uninstallOptionsFromInput(input, prepare), env: context.env },
        context.coldConfig,
      ),
      runtime: Layer.mergeAll(
        PrivateFileAccessService.layer,
        // sudo may ask once, before the first step, only in a terminal run.
        InteractionServiceLayer.layer,
        HostPrivilegeService.layer({
          handoff: { suspend: suspendCommandProgress },
          hasTerminal: () => process.stdin.isTTY === true && process.stderr.isTTY === true,
        }).pipe(Layer.provideMerge(BunProcessRunner.layer)),
        makeHostMaintenanceRegistryLayer(modules),
      ),
      render: (value, renderContext) => renderUninstallResult(value, renderContext, context.setExitCode),
    });
  },
};

export const updateOptionsFromInput = (input: unknown): UpdateOptions => {
  const flags = specFlagsOf(input);
  const channel = flags.channel;
  const only = flags.only;
  return {
    ...(channel === "stable" || channel === "next" || channel === "dev" ? { channel } : {}),
    dryRun: flags["dry-run"] === true,
    ...(only === "core" || only === "plugins" ? { only } : {}),
    selfUpdate: {},
  };
};

export const runUpdateCommand = Effect.fn("UpdateCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const invocation = yield* CliInvocation;
  if (flags.rollback === true) {
    const paths = yield* Effect.try({ try: () => makeLandoPaths(invocation), catch: configRootFailure });
    return yield* rollbackUpdate(
      { recordFile: paths.installRecordFile, pluginsRoot: paths.pluginsDir },
      flags["dry-run"] === true,
    ).pipe(Effect.provide(BunProcessRunner.layer));
  }
  const cli = Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli";
  const runPluginUpdates = yield* makePluginUpdateRunner({
    trustGit: cli ? stringArrayFlag(specFlagsOf(input), "trust-git") : [],
  });
  const paths = yield* Effect.try({ try: () => makeLandoPaths(invocation), catch: configRootFailure });
  return yield* update({
    ...updateOptionsFromInput(input),
    selfUpdate: { recordFile: paths.installRecordFile, pluginsRoot: paths.pluginsDir },
    runPluginUpdates,
  });
});

const updatePluginTone = (status: string): UiTone => {
  if (status === "failed" || status === "error") return "error";
  if (status === "blocked" || status === "skipped") return "warn";
  if (status === "updated") return "ok";
  return "info";
};

export const renderUpdateResult = (result: UpdateResult, ctx?: RenderContext): string => {
  const coreStatus =
    result.coreFailure !== undefined
      ? "failed"
      : result.coreBlocked
        ? "blocked"
        : result.updatedCore
          ? "updated"
          : result.coreUpdateAvailable
            ? "available"
            : "unchanged";
  const coreTone: UiTone =
    coreStatus === "failed"
      ? "error"
      : coreStatus === "blocked" || coreStatus === "available"
        ? "warn"
        : coreStatus === "updated"
          ? "ok"
          : "info";
  const coreRow: UiRow = {
    label: "core",
    tone: coreTone,
    value: coreStatus,
    fields: [
      ...(result.fromVersion === undefined ? [] : [{ label: "from", value: result.fromVersion }]),
      ...(result.toVersion === undefined ? [] : [{ label: "to", value: result.toVersion }]),
    ],
    ...(result.coreFailure === undefined
      ? {}
      : {
          detail: `${result.coreFailure.tag}: ${result.coreFailure.message}`,
          remedy: result.coreFailure.remediation,
        }),
  };
  const pluginRows: UiRow[] = (result.pluginResults ?? []).map((row) => {
    const fields: UiField[] = [
      { label: "current", value: row.currentVersion },
      ...(row.currentCommit === undefined ? [] : [{ label: "current commit", value: row.currentCommit }]),
      ...(row.targetVersion === undefined ? [] : [{ label: "target", value: row.targetVersion }]),
      ...(row.targetCommit === undefined ? [] : [{ label: "target commit", value: row.targetCommit }]),
    ];
    return {
      label: row.name,
      tone: updatePluginTone(row.status),
      value: `${row.status} (${row.reason})`,
      fields,
      ...(row.reason === "trust-required" && row.targetCommit !== undefined
        ? { remedy: `lando update --only=plugins --trust-git=${row.name}@${row.targetCommit}` }
        : {}),
    };
  });
  const sections: UiSection[] = pluginRows.length === 0 ? [] : [uiSection("Plugins", [uiRows(pluginRows)])];
  const docTone = worstUiTone([coreTone, ...pluginRows.map((row) => row.tone ?? "info")]);
  return renderUiResult(
    uiDocument({
      title: result.hasFailures === true ? "Update failed" : "Lando update",
      tone: docTone,
      blocks: [uiRows([coreRow])],
      ...(sections.length === 0 ? {} : { sections }),
    }),
    ctx,
    () => {
      const core = [
        `core: ${coreStatus}`,
        ...(result.fromVersion === undefined ? [] : [`from: ${result.fromVersion}`]),
        ...(result.toVersion === undefined ? [] : [`to: ${result.toVersion}`]),
        ...(result.coreFailure === undefined
          ? []
          : [
              `error: ${result.coreFailure.tag}`,
              result.coreFailure.message,
              `remediation: ${result.coreFailure.remediation}`,
            ]),
      ].join("\n");
      const plugins = (result.pluginResults ?? []).map((row) =>
        [
          `plugin: ${row.name}`,
          `status: ${row.status}`,
          `current: ${row.currentVersion}`,
          ...(row.currentCommit === undefined ? [] : [`current-commit: ${row.currentCommit}`]),
          ...(row.targetVersion === undefined ? [] : [`target: ${row.targetVersion}`]),
          ...(row.targetCommit === undefined ? [] : [`target-commit: ${row.targetCommit}`]),
          `reason: ${row.reason}`,
          ...(row.reason === "trust-required" && row.targetCommit !== undefined
            ? [`after review: lando update --only=plugins --trust-git=${row.name}@${row.targetCommit}`]
            : []),
        ].join("\n"),
      );
      return [core, ...plugins].join("\n\n");
    },
  );
};

export const updateSpec: LandoCommandSpec<UpdateResult> = {
  ...builtInMeta("meta:update"),
  resultSchema: UpdateResultSchema,
  validateInput: (input) => {
    const flags = specFlagsOf(input);
    const field =
      ["channel", "only"].find((key) => typeof flags[key] === "string") ??
      (stringArrayFlag(flags, "trust-git").length > 0 ? "trust-git" : undefined);
    if (flags.rollback !== true || field === undefined) return undefined;
    return new CommandInputValidationError({
      message: `--rollback cannot be used with --${field}.`,
      target: "meta:update",
      field,
      kind: "flag",
      reason: "invalid",
      remediation: "Run lando update --rollback without channel, plugin selection or trust flags.",
    });
  },
  buildRuntime: ({ input, context, selections, makeRuntime }) =>
    input.flags.rollback === true
      ? Layer.empty
      : input.flags["dry-run"] === true
        ? makeRuntime(
            cliRuntimeOptions(
              {
                bootstrap: "plugins",
                plugins: { policy: "bundled-only" },
                telemetry: false,
                logLevel: selections.logLevel,
                renderer: selections.rendererMode,
              },
              context.env,
              context.coldConfig,
            ),
          )
        : undefined,
  completion: (result) =>
    result.hasFailures === true ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 },
  run: runUpdateCommand,
  render: (result, _input, ctx) => renderUpdateResult(result, ctx),
};

export const versionSpec: LandoCommandSpec<VersionResult, never> = {
  ...builtInMeta("meta:version"),
  resultSchema: VersionResultSchema,
  buildRuntime: () => Layer.empty,
  run: () => version,
  render: (result) => result.core,
};

const splitSpecAndArgs = (
  argv: ReadonlyArray<string>,
): { readonly spec: string | undefined; readonly args: ReadonlyArray<string> } => {
  if (argv.length === 0) return { spec: undefined, args: [] };
  const [first, ...rest] = argv;
  return { spec: first, args: rest };
};

export const metaXSpec: LandoCommandSpec<MetaXResult> = {
  ...builtInMeta("meta:x"),
  resultSchema: MetaXResultSchema,
  run: Effect.fn("XCommand.run")(function* (input: unknown) {
    const argv = extractSpecParsedArgv(input);
    const { spec, args } = splitSpecAndArgs(argv);
    if (spec === undefined) {
      return yield* Effect.fail(
        new CommandInputValidationError({
          message: "meta:x requires a package spec as the first positional argument.",
          target: "meta:x",
          field: "spec",
          kind: "arg",
          reason: "required",
          remediation: "Example: lando x prettier",
        }),
      );
    }
    return yield* metaX({ spec, argv: args });
  }),
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result) => renderMetaXResult(result),
};
