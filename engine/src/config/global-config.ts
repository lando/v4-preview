import { type ConfigLayer, configRecord, mergeGlobalConfigSources } from "@lando/paths/config-sources";
import { AgentEnvPatternError, ConfigError } from "@lando/sdk/errors";
import {
  COLOR_MODES,
  GlobalConfig,
  HostEvents,
  LOG_LEVELS,
  type LandoCommandWarning,
  RENDERER_MODES,
  type ValidationIssue,
  closestKeys,
  formatHostEventsIssueMessage,
  formatValidationIssuePath,
  hostEventsSemanticIssues,
  suggestionForUnknownKey,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { Result, Schema, type SchemaIssue } from "effect";
import { reservedToolingNameOwner } from "../commands/ownership.ts";
import { hostEventsShellIssues } from "../planner/host-shell-issues.ts";
import { findAgentEnvPatternNames } from "./agent-env.ts";
import {
  attributeConfigIssue,
  globalConfigIssuesError,
  rejectedEnvIssues,
  reservedCommandAliasConfigIssues,
} from "./global-config-errors.ts";

const excessPaths = (issue: SchemaIssue.Issue, path: readonly PropertyKey[] = []): readonly string[] => {
  switch (issue._tag) {
    case "Pointer":
      return excessPaths(issue.issue, [...path, ...issue.path]);
    case "Encoding":
      return excessPaths(issue.issue, path);
    case "Composite":
    case "AnyOf":
      return issue.issues.flatMap((child) => excessPaths(child, path));
    case "Filter":
      return excessPaths(issue.issue, path);
    case "UnexpectedKey":
      return [JSON.stringify(path.map((key) => (typeof key === "number" ? key : String(key))))];
    default:
      return [];
  }
};

const sourceLabel = (layer: ConfigLayer): string =>
  "file" in layer ? (layer.layer === "config-file" ? "config.yml" : layer.file) : layer.layer;

const sourceContext = (layer: ConfigLayer, path: string) =>
  "file" in layer ? { path, file: layer.file } : { path, layer: layer.layer };

export const decodeGlobalConfigSources = (
  stack: readonly ConfigLayer[],
  options: {
    readonly excessKeys: "warn" | "error";
    /** Ids `notify.commands` may name. */
    readonly commandIds?: ReadonlySet<string>;
    /** Built-in and plugin ids a global `commandAliases.custom` binding may target. */
    readonly aliasTargetIds?: ReadonlySet<string>;
  },
): Result.Result<
  { readonly config: GlobalConfig; readonly warnings: readonly LandoCommandWarning[] },
  ConfigError
> => {
  const file = stack.find((layer) => layer.layer === "config-file");
  const path = file !== undefined && "file" in file ? file.file : "";
  for (const layer of stack) {
    if ("error" in layer && layer.error !== undefined) {
      return Result.fail(new ConfigError(layer.error));
    }
  }
  const merged = mergeGlobalConfigSources(stack);
  const tree = merged.tree;
  const warnings: LandoCommandWarning[] = [];
  for (const layer of stack) {
    for (const [key, value] of Object.entries(layer.tree)) {
      if (
        typeof value === "string" &&
        [...value].some((char) => char.charCodeAt(0) < 32) &&
        (key.endsWith("Root") || /^[A-Za-z]:/.test(value))
      ) {
        const path = formatValidationIssuePath([key]);
        const fileBacked = "file" in layer;
        const variable = layer.layer === "env" ? layer.variables.get(JSON.stringify([key])) : undefined;
        warnings.push({
          code: "LANDO_CONFIG_CONTROL_CHARACTER",
          message: fileBacked
            ? `${sourceLabel(layer)} ${path} decoded with control characters. Double-quoted YAML treats \\t and \\n as escapes.`
            : `${sourceLabel(layer)} ${path} contains control characters.`,
          remediation: fileBacked
            ? "Use single quotes or \\\\."
            : layer.layer === "env"
              ? `Correct or unset ${variable ?? `the environment setting for ${path}`}.`
              : layer.layer === "host"
                ? `Correct ${path} in the host runtime configuration.`
                : `Check the host environment that supplies the default for ${path}.`,
          context: sourceContext(layer, path),
        } satisfies LandoCommandWarning);
      }
    }
  }
  const hostDecoded = Object.hasOwn(tree, "hostEvents")
    ? Schema.decodeUnknownResult(HostEvents)(tree.hostEvents, {
        errors: "all",
        onExcessProperty: "error",
        reportInput: false,
      })
    : undefined;
  const hostIssues =
    hostDecoded === undefined
      ? []
      : Result.isSuccess(hostDecoded)
        ? [
            ...hostEventsSemanticIssues(hostDecoded.success),
            // Authoring checks only: a bad host step must not stop commands that merely read config.
            ...(options.excessKeys === "error" ? hostEventsShellIssues(hostDecoded.success) : []),
          ]
        : validationIssuesFromCause(hostDecoded.failure, { input: tree.hostEvents }).map((issue) => ({
            ...issue,
            path: ["hostEvents", ...issue.path],
            message: formatHostEventsIssueMessage({ ...issue, message: "Invalid host event configuration." }),
          }));
  const schemaTree =
    hostIssues.length === 0
      ? tree
      : Object.fromEntries(Object.entries(tree).filter(([key]) => key !== "hostEvents"));
  const strict = Schema.decodeUnknownResult(GlobalConfig)(schemaTree, {
    errors: "all",
    onExcessProperty: "error",
    reportInput: false,
  });
  if (options.excessKeys === "warn" && Result.isFailure(strict)) {
    const paths = new Set(excessPaths(strict.failure.issue));
    for (const issue of validationIssuesFromCause(strict.failure, { input: schemaTree })) {
      if (!paths.has(JSON.stringify(issue.path))) continue;
      const origin = merged.originAt(issue.path).layer;
      const path = formatValidationIssuePath(issue.path);
      warnings.push({
        code: "LANDO_CONFIG_UNKNOWN_KEY",
        message: `Unknown ${sourceLabel(origin)} key "${path}".`,
        ...(issue.suggestion === undefined ? {} : { remediation: issue.suggestion }),
        context: sourceContext(origin, path),
      } satisfies LandoCommandWarning);
    }
  }
  const decoded =
    options.excessKeys === "warn" && Result.isFailure(strict)
      ? Schema.decodeUnknownResult(GlobalConfig)(schemaTree, { errors: "all", reportInput: false })
      : strict;
  const issues: ValidationIssue[] = [...hostIssues];
  if (typeof tree.renderer === "string" && !RENDERER_MODES.some((mode) => mode === tree.renderer))
    issues.push({
      path: ["renderer"],
      kind: "value",
      message: `Expected one of ${RENDERER_MODES.join(", ")}.`,
    });
  if (typeof tree.logLevel === "string" && !LOG_LEVELS.some((level) => level === tree.logLevel))
    issues.push({ path: ["logLevel"], kind: "value", message: `Expected one of ${LOG_LEVELS.join(", ")}.` });
  if (typeof tree.color === "string" && !COLOR_MODES.some((mode) => mode === tree.color))
    issues.push({ path: ["color"], kind: "value", message: `Expected one of ${COLOR_MODES.join(", ")}.` });
  if (Result.isFailure(decoded))
    issues.push(...validationIssuesFromCause(decoded.failure, { input: schemaTree }));
  else if (decoded.success.hostEvents !== undefined && hostIssues.length === 0)
    issues.push(
      ...hostEventsSemanticIssues(decoded.success.hostEvents),
      ...(options.excessKeys === "error" ? hostEventsShellIssues(decoded.success.hostEvents) : []),
    );
  let cause: AgentEnvPatternError | undefined;
  if (Result.isSuccess(decoded) && decoded.success.notify?.enabled && options.commandIds !== undefined) {
    const commandIds = options.commandIds;
    decoded.success.notify.commands.forEach((id, index) => {
      if (!commandIds.has(id))
        issues.push({
          path: ["notify", "commands", index],
          message: "Unknown canonical command id.",
          suggestion:
            suggestionForUnknownKey(id, [...commandIds]) ??
            "Choose a registered command id, or install and enable the plugin that contributes it.",
        });
    });
  }
  // Authoring check only, like host steps: an alias whose plugin went away must not stop every command
  // that reads config. Routing refuses that alias with CommandAliasTargetError when it is used.
  if (options.excessKeys === "error" && Result.isSuccess(decoded))
    issues.push(...reservedCommandAliasConfigIssues(decoded.success.commandAliases));
  if (options.excessKeys === "error" && Result.isSuccess(decoded) && options.aliasTargetIds !== undefined) {
    const targetIds = options.aliasTargetIds;
    for (const [alias, target] of Object.entries(decoded.success.commandAliases?.custom ?? {})) {
      if (reservedToolingNameOwner(alias) !== undefined || targetIds.has(target)) continue;
      const closeMatches = closestKeys(target, [...targetIds], Number.POSITIVE_INFINITY, 3);
      issues.push({
        path: ["commandAliases", "custom", alias],
        message: `Global alias ${alias} targets ${target}, which is not a built-in or plugin command id.`,
        suggestion: `Choose a built-in or installed plugin command id${
          closeMatches.length === 0 ? "" : ` such as ${closeMatches.join(", ")}`
        }. A global alias can't run an app's tooling task; bind that alias in the app's Landofile commandAliases instead.`,
      });
    }
  }
  if (options.excessKeys === "error" && Result.isSuccess(decoded) && decoded.success.agentEnv !== undefined) {
    const agentEnv = decoded.success.agentEnv;
    const patterns = findAgentEnvPatternNames([...(agentEnv.allow ?? []), ...(agentEnv.deny ?? [])]);
    if (patterns.length > 0) {
      cause = new AgentEnvPatternError({
        message: `agentEnv allow/deny entries must be exact env-var names, not patterns: ${patterns.join(", ")}.`,
        patterns,
        remediation:
          "Replace wildcard or pattern entries with exact env-var names (e.g. CLAUDE_CODE, not CLAUDE_*).",
      });
      for (const field of ["allow", "deny"] as const) {
        agentEnv[field]?.forEach((name, index) => {
          if (patterns.includes(name))
            issues.push({
              path: ["agentEnv", field, index],
              message: cause?.message ?? "Use an exact env-var name.",
            });
        });
      }
    }
  }
  const rejected = rejectedEnvIssues(stack);
  if (issues.length > 0 || rejected.length > 0)
    return Result.fail(
      globalConfigIssuesError(
        [...issues.map((issue) => attributeConfigIssue(issue, merged.originAt(issue.path))), ...rejected],
        path,
        cause,
      ),
    );
  if (Result.isFailure(decoded)) return Result.fail(globalConfigIssuesError([], path));
  return Result.succeed({ config: decoded.success, warnings });
};

export const decodeGlobalConfigFile = (
  input: unknown,
  file: string,
  options?: { readonly commandIds?: ReadonlySet<string>; readonly aliasTargetIds?: ReadonlySet<string> },
): Result.Result<GlobalConfig, ConfigError> => {
  if (!configRecord(input))
    return Result.fail(
      globalConfigIssuesError(
        [
          attributeConfigIssue(
            { path: [], message: "Config must be a map." },
            { layer: { layer: "config-file", file, tree: {} }, path: [] },
          ),
        ],
        file,
      ),
    );
  return Result.map(
    decodeGlobalConfigSources([{ layer: "config-file", file, tree: input }], {
      ...options,
      excessKeys: "error",
    }),
    (value) => value.config,
  );
};

/** Host steps in `hostEvents` that Bun Shell can't run, as the error `lando config validate` reports. */
export const hostEventsShellConfigError = (
  hostEvents: HostEvents | undefined,
  configFile: string,
): ConfigError | undefined => {
  const issues = hostEvents === undefined ? [] : hostEventsShellIssues(hostEvents);
  return issues.length === 0
    ? undefined
    : globalConfigIssuesError(
        issues.map((issue) => ({
          ...issue,
          source: { layer: "config-file", file: configFile, path: issue.path },
        })),
        configFile,
      );
};
