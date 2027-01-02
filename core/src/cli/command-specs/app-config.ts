import { type ConfigDescribeResult, ConfigDescribeResultSchema } from "@lando/engine/config-write/key-schema";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { appConfigUpgrade } from "@lando/engine/operations/app-config-upgrade";
import { APP_CONFIG_SUBCOMMANDS } from "@lando/engine/operations/app-config-view";
import * as LandofileServiceLayer from "@lando/engine/services/landofile-live";
import { RedactionService } from "@lando/redaction/service";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { ConfigLintResult, ConfigUpgradeCommandResult } from "@lando/sdk/schema";
import { LandofileService, type PluginRegistry, Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Predicate } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { APP_CONFIG_MCP_META, builtInMeta } from "../built-in-command-meta";
import {
  type AppConfigOptions,
  type AppConfigResult,
  AppConfigResultSchema,
  type AppConfigSubcommand,
  appConfig,
  appConfigRedactionTokens,
  describeAppConfig,
  presentAppConfigResult,
} from "../commands/app-config";
import {
  type AppConfigExplainResult,
  AppConfigExplainResultSchema,
  appConfigExplain,
  renderAppConfigExplainResult,
} from "../commands/app-config-explain";
import { renderConfigLintResult } from "../commands/app-config-lint";
import {
  type AppConfigMigrateOptions,
  type AppConfigMigrateResult,
  AppConfigMigrateResultSchema,
  appConfigMigrate,
  renderAppConfigMigrateResult,
} from "../commands/app-config-migrate";
import {
  type AppConfigTranslateResult,
  AppConfigTranslateResultSchema,
  appConfigTranslate,
  renderConfigTranslateResult,
} from "../commands/app-config-translate";
import { renderTranslateDiagnostics } from "../commands/app-config-translate-output";
import { renderConfigUpgradeResult } from "../commands/app-config-upgrade";
import { presentConfigKeyDescription } from "../commands/config-key-render";
import { withMaskedSelection } from "../commands/config-redaction";
import { presentConfigBatch } from "../commands/config-write-render";
import { runAppConfig } from "../config-command-runtime";
import { maskedResultText } from "../diagnostic-report";
import { extractSpecFlags } from "../spec/command-boundary";
import type { LandoCommandSpec } from "../spec/command-spec";
import { isMachineResultFormat } from "../spec/format-capabilities";
import {
  booleanFlag,
  commandResultFormat,
  specArgsOf,
  specFlagsOf,
  stringFlag,
} from "../spec/input-coercion";
import { isUnattendedRun } from "../unattended-run";
import {
  configSelectorConflict,
  configWriteOptionsFromInput,
  resolveConfigWriteOptions,
  validateConfigInput,
} from "./shared";

export const appConfigOptionsFromInput = (
  input: unknown,
  fixedSubcommand?: AppConfigSubcommand,
): AppConfigOptions => {
  const {
    subcommand: requested,
    value,
    type,
    editor,
    dryRun,
    ...selection
  } = configWriteOptionsFromInput(input, {
    formats: ["json", "yaml", "table"],
  });
  const flags = specFlagsOf(input);
  const subcommand = fixedSubcommand ?? APP_CONFIG_SUBCOMMANDS.find((verb) => verb === requested);
  const format = selection.format === undefined ? {} : { format: selection.format };
  switch (subcommand) {
    case "set":
    case "unset": {
      const target = {
        ...selection,
        ...(dryRun ? { dryRun } : {}),
        ...(booleanFlag(flags, "local") ? { local: true } : {}),
      };
      if (subcommand === "unset") return { ...target, subcommand };
      return {
        ...target,
        subcommand,
        ...(value === undefined ? {} : { value }),
        ...(type === undefined ? {} : { type }),
      };
    }
    case "edit":
      return {
        ...format,
        subcommand,
        ...(dryRun ? { dryRun } : {}),
        ...(editor === undefined ? {} : { editor }),
      };
    case "validate":
      return { ...format, subcommand };
    case "describe":
      return { ...selection, subcommand };
    case undefined:
    case "view":
    case "get": {
      const source = stringFlag(flags, "source");
      return {
        ...selection,
        ...(subcommand === undefined ? {} : { subcommand }),
        ...(source === "raw" || source === "merged" || source === "resolved" ? { source } : {}),
      };
    }
  }
};

const runAppConfigInput = (input: unknown, subcommand?: AppConfigSubcommand) =>
  resolveConfigWriteOptions(input, appConfigOptionsFromInput(input, subcommand), {
    command: subcommand === undefined ? "app:config" : `app:config:${subcommand}`,
    label: "app:config",
  }).pipe(Effect.flatMap(runAppConfig));

const renderAppConfigInput = (result: AppConfigResult, input: unknown) => {
  const flags = specFlagsOf(input);
  if (result.subcommand === "set" && flags["from-file"] !== undefined) return presentConfigBatch(result);
  const format = appConfigOptionsFromInput(input).format ?? "table";
  return presentAppConfigResult(result, format, booleanFlag(flags, "summary"));
};

export const appConfigSpec: LandoCommandSpec<AppConfigResult> = withMaskedSelection<AppConfigResult>({
  ...builtInMeta("app:config"),
  resultSchema: AppConfigResultSchema,
  validateInput: (input) => validateConfigInput("app:config", input),
  run: runAppConfigInput,
  documentOutput: {
    format: "yaml",
    reason:
      "Only a full resolved view emits a canonical bare Landofile. Authored views, projections, get and writes use the normal result envelope.",
    when: (input) => {
      const options = appConfigOptionsFromInput(input);
      return (
        (options.subcommand === undefined || options.subcommand === "view") &&
        (options.source ?? "resolved") === "resolved" &&
        options.path === undefined
      );
    },
  },
  redactionTokens: appConfigRedactionTokens,
  render: renderAppConfigInput,
});

const appConfigMcpMeta = (id: "app:config:get" | "app:config:view") => {
  const meta = APP_CONFIG_MCP_META.find((entry) => entry.id === id);
  if (meta === undefined) throw new TypeError(`Missing APP_CONFIG_MCP_META entry for ${id}`);
  return meta;
};

const unmaskedMcpSpecs: ReadonlyArray<
  LandoCommandSpec<
    AppConfigResult,
    Effect.Error<ReturnType<typeof appConfig>> | CommandInputValidationError,
    Effect.Services<ReturnType<typeof appConfig>>
  >
> = [
  {
    ...appConfigMcpMeta("app:config:get"),
    resultSchema: AppConfigResultSchema,
    run: (input) => {
      const options = appConfigOptionsFromInput(input, "get");
      const conflict = configSelectorConflict("app:config:get", options);
      return conflict === undefined ? appConfig(options) : Effect.fail(conflict);
    },
    redactionTokens: appConfigRedactionTokens,
    render: (result, input) =>
      presentAppConfigResult(result, appConfigOptionsFromInput(input).format ?? "table", false),
  },
  {
    ...appConfigMcpMeta("app:config:view"),
    resultSchema: AppConfigResultSchema,
    run: (input) => appConfig(appConfigOptionsFromInput(input, "view")),
    redactionTokens: appConfigRedactionTokens,
    render: (result, input) =>
      presentAppConfigResult(result, appConfigOptionsFromInput(input).format ?? "table", false),
  },
];
export const appConfigMcpSpecs = unmaskedMcpSpecs.map((spec) => withMaskedSelection(spec));

export const appConfigDescribeSpec: LandoCommandSpec<
  ConfigDescribeResult,
  Effect.Error<ReturnType<typeof describeAppConfig>>,
  never
> = {
  ...builtInMeta("app:config:describe"),
  resultSchema: ConfigDescribeResultSchema,
  run: (input) => describeAppConfig(appConfigOptionsFromInput(input, "describe")),
  render: (result) => presentConfigKeyDescription(result, "Landofile"),
};

export const appConfigExplainSpec: LandoCommandSpec<AppConfigExplainResult> = {
  ...builtInMeta("app:config:explain"),
  resultSchema: AppConfigExplainResultSchema,
  run: () => appConfigExplain(),
  render: (_result, _input, ctx) => maskedResultText(renderAppConfigExplainResult, ctx),
};

export const appConfigLintSpec: LandoCommandSpec<
  ConfigLintResult,
  Effect.Error<ReturnType<typeof appConfigLint>>,
  PluginRegistry
> = {
  ...builtInMeta("app:config:lint"),
  resultSchema: ConfigLintResult,
  run: () => appConfigLint(),
  completion: (result) => ({ ok: true, exitCode: result.valid ? 0 : 1 }),
  render: (result, _input, ctx) => ({
    _tag: "DiagnosticReport",
    compose: (redact) => renderConfigLintResult(result, redact, ctx),
  }),
};

/** Nobody can approve hunks in an unattended run, so it counts as one started with --no-interactive. */
export const appConfigMigrateOptionsFromInput = Effect.fnUntraced(function* (input: unknown) {
  const flags = specFlagsOf(input);
  return {
    dryRun: booleanFlag(flags, "dry-run"),
    yes: booleanFlag(flags, "yes"),
    nonInteractive:
      booleanFlag(flags, "no-interactive") ||
      booleanFlag(flags, "non-interactive") ||
      (yield* isUnattendedRun(input)),
  } satisfies AppConfigMigrateOptions;
});

export const appConfigMigrateSpec: LandoCommandSpec<AppConfigMigrateResult> = {
  ...builtInMeta("app:config:migrate"),
  resultSchema: AppConfigMigrateResultSchema,
  run: Effect.fn("ConfigMigrateCommand.run")(function* (input: unknown) {
    const privateFileAccess = yield* PrivateFileAccessService;
    return yield* appConfigMigrate({
      ...(yield* appConfigMigrateOptionsFromInput(input)),
      privateFileAccess,
    });
  }),
  render: (result, _input, ctx) => renderAppConfigMigrateResult(result, ctx),
};

export const appConfigTranslateSpec: LandoCommandSpec<AppConfigTranslateResult> = {
  ...builtInMeta("app:config:translate"),
  resultSchema: AppConfigTranslateResultSchema,
  run: Effect.fn("ConfigTranslateCommand.run")(function* (input: unknown) {
    const flags = extractSpecFlags(input);
    const files = Array.isArray(flags.file)
      ? flags.file.filter((file): file is string => typeof file === "string")
      : undefined;
    const privateFileAccess = yield* PrivateFileAccessService;
    const renderer = yield* Renderer;
    const redaction = yield* RedactionService;
    const hostEnv = (yield* CliInvocation).env;
    return yield* appConfigTranslate({
      write: flags.write === true,
      list: flags.list === true,
      detect: flags.detect === true,
      restorePhpExtensions: flags["restore-php-extensions"] === true,
      ...(typeof flags.from === "string" ? { from: flags.from } : {}),
      ...(typeof flags.to === "string" ? { to: flags.to } : {}),
      ...(files === undefined ? {} : { files }),
      privateFileAccess,
      ...(isMachineResultFormat(commandResultFormat(input))
        ? {}
        : {
            onWriteBlocked: (diagnostics) =>
              redaction
                .forProfile("secrets", { hostEnv })
                .pipe(
                  Effect.flatMap((redactor) =>
                    renderer.output.stderr(
                      `${redactor.redactString(renderTranslateDiagnostics(diagnostics))}\n`,
                    ),
                  ),
                ),
          }),
    });
  }),
  documentOutput: {
    format: "yaml",
    reason:
      "the default preview emits the translated v4 Landofile itself, the artifact `--write` would persist, so it is a product document rather than the result envelope in another shape. The list, detect and write modes emit status text and use the envelope.",
    when: (input) => {
      const flags = extractSpecFlags(input);
      return flags.list !== true && flags.detect !== true && flags.write !== true;
    },
  },
  render: (result, _input, ctx) => renderConfigTranslateResult(result, "yaml", ctx),
};

const makeAppConfigVerbSpec = (
  subcommand: Extract<AppConfigSubcommand, "set" | "unset" | "edit" | "validate">,
): LandoCommandSpec<AppConfigResult> => ({
  ...builtInMeta(`app:config:${subcommand}`),
  resultSchema: AppConfigResultSchema,
  run: (input) => runAppConfigInput(input, subcommand),
  render: renderAppConfigInput,
});

export const appConfigSetSpec = makeAppConfigVerbSpec("set");
export const appConfigUnsetSpec = makeAppConfigVerbSpec("unset");
export const appConfigEditSpec = makeAppConfigVerbSpec("edit");
export const appConfigValidateSpec = makeAppConfigVerbSpec("validate");

const cliHost = (input: unknown): boolean =>
  Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli";

export const appConfigUpgradeOptionsFromInput = (input: unknown) => {
  const args = specArgsOf(input);
  const flags = specFlagsOf(input);
  const id = typeof args.id === "string" && args.id.length > 0 ? args.id : undefined;
  return {
    ...(id === undefined ? {} : { id }),
    dryRun: booleanFlag(flags, "dry-run"),
    local: booleanFlag(flags, "local"),
    dismiss: booleanFlag(flags, "dismiss"),
    allowWrite: cliHost(input),
  };
};

export const validateAppConfigUpgradeInput = (input: unknown): CommandInputValidationError | undefined => {
  const options = appConfigUpgradeOptionsFromInput(input);
  if (options.dismiss === true && options.id === undefined) {
    return new CommandInputValidationError({
      message: "`lando app:config:upgrade --dismiss` needs an upgrade id.",
      target: "app:config:upgrade",
      field: "id",
      kind: "arg",
      reason: "required",
      remediation: "Run `lando app:config:upgrade --dismiss <id>` with an id from the listing.",
    });
  }
  return undefined;
};

export const appConfigUpgradeSpec: LandoCommandSpec<typeof ConfigUpgradeCommandResult.Type> = {
  ...builtInMeta("app:config:upgrade"),
  resultSchema: ConfigUpgradeCommandResult,
  validateInput: validateAppConfigUpgradeInput,
  run: Effect.fn("ConfigUpgradeCommand.run")(function* (input: unknown) {
    const invalid = validateAppConfigUpgradeInput(input);
    if (invalid !== undefined) return yield* Effect.fail(invalid);
    const { cwd } = yield* CliInvocation;
    const existing = yield* Effect.serviceOption(LandofileService);
    const operation = appConfigUpgrade({ ...appConfigUpgradeOptionsFromInput(input), cwd });
    return yield* Option.isSome(existing)
      ? operation.pipe(Effect.provideService(LandofileService, existing.value))
      : operation.pipe(Effect.provide(LandofileServiceLayer.layerDefault));
  }),
  render: (result, _input, ctx) => renderConfigUpgradeResult(result, ctx),
};
