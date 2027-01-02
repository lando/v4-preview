import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { configEditRecoveryDir, resolveLandoRoots } from "@lando/paths";
import { type ConfigLayer, InvalidConfigFile, mergeGlobalConfigSources } from "@lando/paths/config-sources";
import { shellArg } from "@lando/paths/shell-quote";
import { DuplicateYamlKeyError, MinimalYamlError } from "@lando/paths/yaml-min";
import {
  SchemaDeclarationInputAnnotationId,
  mapFailures,
  selectedValue,
  structuralRedaction,
} from "@lando/sdk/command-result";
import {
  ConfigError,
  type ConfigWriteConflictError,
  type LandoCommandError,
  LandofileWriteValidationError,
  NotImplementedError,
  StateStoreError,
} from "@lando/sdk/errors";
import {
  ConfigAffectedPaths,
  GlobalConfigView,
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseValidationIssuePath,
  renamedConfigKey,
  validationIssue,
} from "@lando/sdk/schema";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result, Schema } from "effect";
import { configFileError } from "../config/config-file-error.ts";
import {
  configDiscoveryFile,
  configSourceStack,
  decodeConfigStack,
  validateConfigRevision,
} from "../config/config-repair.ts";
import { withConfigRootResolution } from "../config/roots.ts";
import { configYamlSyntax } from "../config-write/document.ts";
import { getAtPath } from "../config-write/dot-path";
import type { EditorRunner } from "../config-write/editor.ts";
import {
  ConfigDescribeResultSchema,
  describeConfigKey,
  isAppOnlyConfigKey,
  unknownConfigKey,
} from "../config-write/key-schema.ts";
import { type ConfigWriteAttempt, configStore, editConfig, mutateConfig } from "../config-write/mutation.ts";
import { type ConfigMasking, readConfigValue } from "../config-write/selector.ts";
import { runEditVerb, runSetVerb, runUnsetVerb } from "../config-write/verbs";
import type { ValueType } from "../config-write/write-core";
import { registerLandofileRedaction, withEventCommandRedaction } from "../services/app-plan-redaction.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { GlobalConfigSources } from "../services/config.ts";

// allow: SIZE_OK — this behavior-preserving extraction keeps one config operation on one engine seam.

export type { EditorRunInput, EditorRunResult, EditorRunner } from "../config-write/editor.ts";

export const CONFIG_SUBCOMMANDS = [
  "view",
  "get",
  "set",
  "unset",
  "edit",
  "validate",
  "describe",
  "telemetry",
  "translate",
] as const;
export interface ConfigOptions {
  readonly subcommand?: Exclude<(typeof CONFIG_SUBCOMMANDS)[number], "describe">;
  readonly key?: string;
  readonly value?: string;
  /** The input came from a file or stdin and must not be echoed in diagnostics. */
  readonly redactValue?: boolean;
  readonly type?: ValueType;
  readonly format?: "json" | "yaml" | "table";
  readonly path?: string;
  readonly source?: "raw" | "resolved";
  readonly dryRun?: boolean;
  readonly editor?: string;
  readonly configPath?: string;
  readonly editorRunner?: EditorRunner;
  /** Working directory a bootstrap-none view resolves app plugins from, for host-step masking. */
  readonly cwd?: string;
}

const ConfigValueResultSchema = Schema.Struct({
  config: Schema.optionalKey(Schema.Never),
  raw: Schema.optionalKey(Schema.Never),
  subcommand: Schema.Literals(["edit", "validate", "telemetry"]),
  key: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Unknown),
  path: Schema.optionalKey(Schema.String),
  format: Schema.Union([Schema.Literal("json"), Schema.Literal("yaml"), Schema.Literal("table")]),
  telemetry: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean,
      source: Schema.Union([
        Schema.Literal("flag"),
        Schema.Literal("env"),
        Schema.Literal("config"),
        Schema.Literal("default"),
      ]),
    }),
  ),
  changed: Schema.optionalKey(Schema.Boolean),
  dryRun: Schema.optionalKey(Schema.Boolean),
  merged: Schema.optionalKey(Schema.Boolean),
  valid: Schema.optionalKey(Schema.Boolean),
  issues: Schema.optionalKey(Schema.Array(Schema.String)),
  configPath: Schema.optionalKey(Schema.String),
});
const ConfigReadFields = {
  changed: Schema.optionalKey(Schema.Never),
  merged: Schema.optionalKey(Schema.Never),
  dryRun: Schema.optionalKey(Schema.Never),
  valid: Schema.optionalKey(Schema.Never),
  issues: Schema.optionalKey(Schema.Never),
  telemetry: Schema.optionalKey(Schema.Never),
  configPath: Schema.optionalKey(Schema.Never),
};
const ConfigProjectionResultSchema = Schema.Struct({
  ...ConfigReadFields,
  subcommand: Schema.Literals(["get", "view"]),
  key: Schema.String,
  value: Schema.optionalKey(Schema.Unknown.annotate(selectedValue)),
  config: Schema.optionalKey(Schema.Never),
  raw: Schema.optionalKey(Schema.Never),
  format: ConfigValueResultSchema.fields.format,
});
const ConfigViewFields = {
  ...ConfigReadFields,
  subcommand: Schema.optionalKey(Schema.Literal("view")),
  key: Schema.optionalKey(Schema.Never),
  value: Schema.optionalKey(Schema.Never),
  format: ConfigValueResultSchema.fields.format,
};
/** config.yml as written, valid or not; redaction reads the config schema where the data fits. */
const RawConfig = Schema.Unknown.annotate({ [SchemaDeclarationInputAnnotationId]: GlobalConfigView.ast });
const ConfigReadResultSchema = Schema.Union([
  ConfigProjectionResultSchema,
  Schema.Struct({ ...ConfigViewFields, config: GlobalConfigView, raw: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ ...ConfigViewFields, raw: RawConfig, config: Schema.optionalKey(Schema.Never) }),
]);
const ConfigMutationResultSchema = Schema.Struct({
  subcommand: Schema.Literals(["set", "unset"]),
  key: Schema.String,
  format: ConfigValueResultSchema.fields.format,
  changed: Schema.Boolean,
  dryRun: Schema.Boolean,
  configPath: Schema.String,
  affectedPaths: ConfigAffectedPaths,
});
export const ConfigResultSchema = Schema.Union([
  ConfigReadResultSchema,
  ConfigMutationResultSchema,
  ConfigValueResultSchema,
  Schema.Struct({ ...ConfigDescribeResultSchema.fields, format: ConfigValueResultSchema.fields.format }),
]);
export type ConfigResult = typeof ConfigResultSchema.Type;

const translateRemediation =
  "`lando config translate` is app-scoped. Use `lando app config translate` inside an app.";

const configReadError = (path: string, cause: unknown): ConfigError => {
  if (cause instanceof Error) return configFileError(new InvalidConfigFile(path, cause));
  return new ConfigError({
    message: `Failed to read global config ${path}: ${String(cause)}`,
    path,
    cause,
    remediation: `Fix permissions on ${path} or restore it, then retry the config command.`,
  });
};

const configWriteError = (path: string, cause: unknown): ConfigError =>
  new ConfigError({
    message: `Failed to write global config: ${path}`,
    path,
    cause,
    remediation: `Make ${path} writable, then retry \`lando config set\` or \`lando config edit\`.`,
  });

const resolveConfigWritePath = (options: ConfigOptions): string => options.configPath ?? "";

const readRawConfig = (path: string, layers?: readonly ConfigLayer[]) => {
  const layer = layers?.find((entry) => entry.layer === "config-file" && entry.file === path);
  if (layer?.layer === "config-file")
    return layer.error ? Effect.fail(configFileError(layer.error)) : Effect.succeed(layer.tree);
  return Effect.try({
    try: () => configYamlSyntax.parse(existsSync(path) ? readFileSync(path, "utf8") : ""),
    catch: (cause) => configReadError(path, cause),
  });
};

const parseConfigText = (path: string) => (text: string) =>
  Effect.try({ try: () => configYamlSyntax.parse(text), catch: (cause) => configReadError(path, cause) });

const installationStore = (path: string) =>
  configStore({
    file: path,
    command: "lando config",
    commandId: "meta:config",
    label: "global config",
    ready: Effect.void,
    readFailure: (cause) => configReadError(path, cause),
    writeFailure: (cause) => configWriteError(path, cause),
    // The conflicting save may have left config.yml unreadable, so fall back to the roots it can't set.
    recoveryDir: GlobalConfigSources.pipe(
      Effect.flatMap((inputs) => {
        const recoveryDir = (sources: typeof inputs.sources) =>
          withConfigRootResolution(() =>
            configEditRecoveryDir(
              resolveLandoRoots({ ...inputs.rootOverrides, env: inputs.env, host: inputs.host, sources }, [
                "userDataRoot",
              ]).userDataRoot,
            ),
          );
        return recoveryDir(inputs.sources).pipe(
          Effect.catch(() => recoveryDir({ ...inputs.sources, user: false })),
        );
      }),
    ),
  }).lockedBy<ConfigError>((body) =>
    PrivateFileAccessService.pipe(
      Effect.flatMap((access) =>
        withAdvisoryLockUsing(access, { resource: "the global config", wait: "operation" })(
          path,
          "config-write",
          body,
        ),
      ),
      mapFailures((cause) =>
        cause instanceof StateStoreError
          ? new ConfigError({
              message: `Could not lock ${path} for writing.`,
              path,
              cause,
              remediation:
                cause.remediation ?? "Wait for the other `lando config` command to finish, then retry.",
            })
          : cause,
      ),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );

const decodeConfigRevision = (input: unknown, path: string, role: "candidate" | "baseline") =>
  validateConfigRevision(input, path, role).pipe(
    Effect.map(Result.mapError((error) => error.issues ?? [validationIssue([], error.message)])),
  );
const installationDocument = (
  path: string,
  attempt: ConfigWriteAttempt<ConfigError, ConfigError, GlobalConfigSources>,
) => ({
  file: path,
  readText: Effect.succeed(attempt.text),
  syntax: { ...configYamlSyntax, parse: parseConfigText(path) },
  configCommand: "lando config",
  schema: "GlobalConfig" as const,
  // The mutation tree carries values but not the candidate YAML's anchor and merge locations.
  decode: (input: unknown, candidateText?: string) =>
    candidateText === undefined
      ? decodeConfigRevision(input, path, "candidate")
      : parseConfigText(path)(candidateText).pipe(
          Effect.flatMap((tree) => decodeConfigRevision(tree, path, "candidate")),
        ),
  decodeBaseline: (input: unknown) => decodeConfigRevision(input, path, "baseline"),
  writeText: attempt.writeText,
});
const HOST_EVENTS_HAND_EDIT =
  "hostEvents can only be changed by editing config.yml. Use `lando config edit` or edit the file itself.";

const hostEventsWriteError = (key: string, file: string): LandofileWriteValidationError =>
  new LandofileWriteValidationError({
    message: `Cannot change ${key} through \`lando config\`. ${HOST_EVENTS_HAND_EDIT}`,
    file,
    path: key,
    issues: [validationIssue(["hostEvents"], HOST_EVENTS_HAND_EDIT)],
    remediation: HOST_EVENTS_HAND_EDIT,
  });

export const configMasking: ConfigMasking = { policy: structuralRedaction(GlobalConfigView) };

/**
 * Sensitive values the global config's `hostEvents` steps give their commands, registered and
 * carried on the result as `eventCommandRedactionTokens`, apart from `redactionTokens`: that
 * field marks a complete token set a masked selection already collected from the document, so
 * carrying this partial set there would displace the name-based tokens a view or get still needs.
 */
const hostEventRedactionTokens = (
  document: unknown,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string | undefined,
) =>
  withEventCommandRedaction({ substring: [], wholeToken: [], publicValues: new Set() }, [document], {
    coldEnv: env,
    ...(cwd === undefined ? {} : { coldCwd: cwd, appRoot: cwd }),
  }).pipe(
    Effect.flatMap(registerLandofileRedaction),
    Effect.map((values) => values.substring),
  );

const unknownKeyError = (
  verb: "set" | "get",
  {
    path,
    unknown: { parent, suggestion },
  }: {
    readonly path: ValidationIssuePath;
    readonly unknown: NonNullable<ReturnType<typeof unknownConfigKey>>;
  },
  file: string,
): LandofileWriteValidationError => {
  const key = formatValidationIssuePath(path);
  const parentKey = formatValidationIssuePath(parent);
  return new LandofileWriteValidationError({
    message: `Cannot ${verb} ${key}: it is not a config.yml key.`,
    file,
    path: key,
    issues: [validationIssue(path, "Not a config.yml key.", suggestion)],
    remediation: `${suggestion === undefined ? "" : `${suggestion} `}Run \`lando config describe${parentKey === "" ? "" : ` ${shellArg(parentKey)}`}\` to list the valid keys.`,
  });
};

const metaConfigSet = Effect.fnUntraced(function* (
  options: ConfigOptions,
): Effect.fn.Return<
  typeof ConfigMutationResultSchema.Type,
  ConfigError | ConfigWriteConflictError | LandofileWriteValidationError | NotImplementedError,
  GlobalConfigSources
> {
  const key = options.key ?? options.path;
  const raw = options.value;
  const path = resolveConfigWritePath(options);
  if (key === undefined || raw === undefined) {
    return yield* Effect.fail(
      new LandofileWriteValidationError({
        message: "`lando config set` requires a <key.path> and a <value>.",
        file: "",
        issues: [validationIssue([], "Missing key path or value.")],
        remediation:
          "Usage: `lando config set <key.path> <value> [--type string|number|boolean|json|yaml]`, or --value-file <path> instead of <value>.",
      }),
    );
  }
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(installationStore(path), { verb: "set", dryRun }, (attempt) =>
    runSetVerb({
      ...installationDocument(path, attempt),
      key,
      checkPath: (target, safeIssuePath) => {
        const [root] = target;
        if (root === "hostEvents") return hostEventsWriteError(key, path);
        const unknown = unknownConfigKey(target);
        if (unknown === undefined) return undefined;
        if (safeIssuePath !== undefined) {
          const message = "The change would introduce an unsupported config.yml key.";
          return new LandofileWriteValidationError({
            message,
            file: path,
            path: key,
            issues: [validationIssue(safeIssuePath, message)],
            remediation: "Run `lando config describe` to list the valid keys.",
          });
        }
        if (typeof root !== "string" || !isAppOnlyConfigKey(root))
          return unknownKeyError("set", { path: target, unknown }, path);
        return new LandofileWriteValidationError({
          message: `Cannot set ${key} in config.yml.`,
          file: path,
          path: key,
          issues: [validationIssue([root], `\`${root}\` is a Landofile key, not a config.yml key.`)],
          remediation: `Run \`lando app:config set ${shellArg(key)} <value>\` to change this app's Landofile.`,
        });
      },
      raw,
      type: options.type,
      redactValue: options.redactValue,
      dryRun,
    }),
  );
  return {
    subcommand: "set",
    key,
    changed: outcome.changed,
    affectedPaths: outcome.affectedPaths,
    dryRun: outcome.dryRun,
    configPath: path,
    format: options.format ?? "table",
  };
});

const metaConfigUnset = Effect.fnUntraced(function* (
  options: ConfigOptions,
): Effect.fn.Return<
  typeof ConfigMutationResultSchema.Type,
  ConfigError | ConfigWriteConflictError | LandofileWriteValidationError | NotImplementedError,
  GlobalConfigSources
> {
  const key = options.key ?? options.path;
  if (key === undefined) {
    return yield* Effect.fail(
      new LandofileWriteValidationError({
        message: "`lando config unset` requires a <key.path>.",
        file: "",
        issues: [validationIssue([], "Missing key path.")],
        remediation: "Usage: `lando config unset <key.path>`.",
      }),
    );
  }
  const path = resolveConfigWritePath(options);
  const dryRun = options.dryRun === true;
  const outcome = yield* mutateConfig(installationStore(path), { verb: "unset", dryRun }, (attempt) =>
    runUnsetVerb({
      ...installationDocument(path, attempt),
      key,
      checkPath: ([root]) => (root === "hostEvents" ? hostEventsWriteError(key, path) : undefined),
      dryRun,
    }),
  );
  return {
    subcommand: "unset",
    key,
    changed: outcome.changed,
    affectedPaths: outcome.affectedPaths,
    dryRun: outcome.dryRun,
    configPath: path,
    format: options.format ?? "table",
  };
});

const metaConfigValidate = Effect.fnUntraced(function* (
  options: ConfigOptions,
): Effect.fn.Return<
  typeof ConfigValueResultSchema.Type,
  ConfigError | LandofileWriteValidationError,
  GlobalConfigSources
> {
  const path = resolveConfigWritePath(options);
  const stack = yield* configSourceStack(path, "invocation");
  const decoded = yield* decodeConfigStack(stack, "error");
  if (Result.isFailure(decoded)) return yield* Effect.fail(decoded.failure);
  return {
    subcommand: "validate",
    valid: true,
    issues: [],
    configPath: path,
    format: options.format ?? "table",
  };
});

const metaConfigEdit = Effect.fnUntraced(function* (
  options: ConfigOptions,
): Effect.fn.Return<
  typeof ConfigValueResultSchema.Type,
  ConfigError | ConfigWriteConflictError | LandofileWriteValidationError | NotImplementedError,
  GlobalConfigSources
> {
  const path = resolveConfigWritePath(options);
  const runner = options.editorRunner;
  const dryRun = options.dryRun === true;
  const outcome = yield* editConfig(
    installationStore(path),
    {
      dryRun,
      openEditor:
        runner === undefined
          ? undefined
          : (content) => runner({ name: "lando-config", content, cwd: dirname(path) }),
    },
    (attempt) => {
      const { edited } = attempt;
      return runEditVerb({
        ...installationDocument(path, attempt),
        dryRun,
        openEditor: edited === undefined ? undefined : () => Effect.succeed(edited),
        syntax: {
          ...configYamlSyntax,
          parse: (content) =>
            Effect.try({
              try: () => configYamlSyntax.parse(content),
              catch: (cause) =>
                cause instanceof DuplicateYamlKeyError
                  ? configFileError(new InvalidConfigFile(path, cause))
                  : new LandofileWriteValidationError({
                      message: `The edited config is not valid YAML: ${cause instanceof Error ? cause.message : String(cause)}`,
                      file: path,
                      issues: [validationIssue([], cause instanceof Error ? cause.message : String(cause))],
                      remediation: `${cause instanceof MinimalYamlError ? cause.remediation : "Fix the YAML syntax so it parses, then retry."} The file was left unchanged.`,
                    }),
            }),
        },
      });
    },
  );
  return {
    subcommand: "edit",
    ...outcome,
    configPath: path,
    format: options.format ?? "table",
  };
});

/** `meta:config` input: every {@link ConfigOptions} subcommand plus the schema-only `describe`. */
export type MetaConfigOptions = Omit<ConfigOptions, "subcommand"> & {
  readonly subcommand?: ConfigOptions["subcommand"] | "describe";
};

/** Describes a `config.yml` key from the GlobalConfig schema; reads no config source. */
export const describeConfig = Effect.fn("AppOperation.configDescribe")(function* (
  options: Pick<ConfigOptions, "key" | "path" | "format">,
) {
  return {
    subcommand: "describe" as const,
    format: options.format ?? "table",
    ...(yield* describeConfigKey("installation", options.key ?? options.path)),
  };
});

export const config = Effect.fn("AppOperation.config")(function* (
  inputOptions: ConfigOptions = {},
): Effect.fn.Return<
  | (typeof ConfigMutationResultSchema.Type & { readonly eventCommandRedactionTokens?: readonly string[] })
  | (typeof ConfigValueResultSchema.Type & { readonly eventCommandRedactionTokens?: readonly string[] })
  | (typeof ConfigReadResultSchema.Type & { readonly eventCommandRedactionTokens?: readonly string[] }),
  | ConfigError
  | ConfigWriteConflictError
  | LandoCommandError
  | LandofileWriteValidationError
  | NotImplementedError,
  GlobalConfigSources
> {
  const inputs = yield* GlobalConfigSources;
  const options = {
    ...inputOptions,
    configPath:
      inputOptions.configPath ?? (yield* withConfigRootResolution(() => configDiscoveryFile(inputs))),
  };
  const subcommand = options.subcommand ?? "view";
  if (subcommand === "telemetry") {
    const action = options.key ?? "status";
    if (action !== "off" && action !== "status")
      return yield* Effect.fail(
        new NotImplementedError({
          message: `meta:config telemetry ${action} is not supported.`,
          commandId: "meta:config",
          remediation: "Use `lando config telemetry status` or `lando config telemetry off`.",
        }),
      );
    if (action === "off") {
      const written = yield* metaConfigSet({
        ...options,
        key: "telemetry.enabled",
        value: "false",
        type: "boolean",
      });
      const stack = yield* configSourceStack(options.configPath);
      const merged = mergeGlobalConfigSources(stack);
      const enabled = getAtPath(merged.tree, "telemetry.enabled");
      const source = merged.originAt(["telemetry", "enabled"]).layer.layer === "env" ? "env" : "config";
      return {
        ...written,
        value: false,
        telemetry: { enabled: typeof enabled === "boolean" ? enabled : false, source },
        subcommand: "telemetry",
      };
    }
    const stack = yield* configSourceStack(options.configPath, "invocation");
    const decoded = yield* decodeConfigStack(stack, "warn");
    if (Result.isFailure(decoded)) return yield* Effect.fail(decoded.failure);
    yield* publishCommandWarnings(decoded.success.warnings);
    const origin = mergeGlobalConfigSources(stack).originAt(["telemetry", "enabled"]).layer.layer;
    const source = origin === "env" ? "env" : origin === "default" ? "default" : "config";
    return {
      subcommand: "telemetry",
      telemetry: { enabled: decoded.success.config.telemetry.enabled, source },
      changed: false,
      configPath: options.configPath,
      format: options.format ?? "table",
    };
  }
  if (subcommand === "set") return yield* metaConfigSet(options);
  if (subcommand === "unset") return yield* metaConfigUnset(options);
  if (subcommand === "validate") return yield* metaConfigValidate(options);
  if (subcommand === "edit") return yield* metaConfigEdit(options);

  if (subcommand === "translate") {
    return yield* Effect.fail(
      new NotImplementedError({
        message: `meta:config ${subcommand} is not available here.`,
        commandId: "meta:config",
        remediation: translateRemediation,
      }),
    );
  }

  const key = options.key ?? options.path;
  const format = options.format ?? "table";
  const select = (document: unknown, key: string, masking?: ConfigMasking) =>
    readConfigValue(document, key, options.configPath, masking).pipe(
      Effect.map((value) => ({ subcommand, key, ...(value === undefined ? {} : { value }), format })),
    );
  if (options.source === "raw") {
    const raw = yield* inputs.sources.user
      ? readRawConfig(options.configPath, yield* configSourceStack(options.configPath, "invocation"))
      : Effect.succeed({});
    const eventCommandRedactionTokens = yield* hostEventRedactionTokens(raw, inputs.env, options.cwd);
    const eventTokens = eventCommandRedactionTokens.length === 0 ? {} : { eventCommandRedactionTokens };
    return key === undefined
      ? { raw, format, ...eventTokens }
      : { ...(yield* select(raw, key, configMasking)), ...eventTokens };
  }
  const path = parseValidationIssuePath(key ?? "") ?? [];
  const unknown = unknownConfigKey(path);
  if (unknown !== undefined && renamedConfigKey(path) !== undefined)
    return yield* Effect.fail(unknownKeyError("get", { path, unknown }, options.configPath));
  const stack = yield* configSourceStack(options.configPath, "invocation");
  const decoded = yield* decodeConfigStack(stack, "warn");
  if (Result.isFailure(decoded)) return yield* Effect.fail(decoded.failure);
  yield* publishCommandWarnings(decoded.success.warnings);
  const merged = yield* Schema.encodeEffect(GlobalConfigView)(decoded.success.config).pipe(
    mapFailures(
      (cause) =>
        new ConfigError({
          message: "Failed to project public global config.",
          cause,
          remediation: "Run `lando config validate` and repair invalid global config keys before retrying.",
        }),
    ),
  );

  const eventCommandRedactionTokens = yield* hostEventRedactionTokens(merged, inputs.env, options.cwd);
  const eventTokens = eventCommandRedactionTokens.length === 0 ? {} : { eventCommandRedactionTokens };
  return key === undefined
    ? { config: merged, format, ...eventTokens }
    : { ...(yield* select(merged, key, configMasking)), ...eventTokens };
});

/** Every `meta:config` subcommand, including the schema-only `describe`. */
export const runConfig = ({ subcommand, ...options }: MetaConfigOptions = {}) =>
  subcommand === "describe"
    ? describeConfig(options)
    : config(subcommand === undefined ? options : { ...options, subcommand });
