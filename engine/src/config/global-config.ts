import {
  type ConfigLayer,
  configRecord,
  mergeGlobalConfigSources,
  usableRoot,
} from "@lando/paths/config-sources";
import { ROOT_ENV_VARIABLES } from "@lando/paths/overlay";
import { AgentEnvPatternError, type ConfigError } from "@lando/sdk/errors";
import {
  COLOR_MODES,
  GlobalConfig,
  HostEvents,
  LOG_LEVELS,
  type LandoCommandWarning,
  RENDERER_MODES,
  type ValidationIssue,
  formatHostEventsIssueMessage,
  hostEventsSemanticIssues,
  routerPortPairIssues,
  suggestionForUnknownKey,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import type { BuiltInCommandFacts } from "../commands/ownership.ts";
import { hostEventsShellIssues } from "../planner/host-shell-issues.ts";
import { findAgentEnvPatternNames } from "./agent-env.ts";
import { configFileError } from "./config-file-error.ts";
import { globalCommandAliasIssues } from "./global-config-aliases.ts";
import { attributeConfigIssue, globalConfigIssuesError, rejectedEnvIssues } from "./global-config-errors.ts";
import { controlCharacterWarnings, unknownKeyWarnings } from "./global-config-warnings.ts";

export const decodeGlobalConfigSources = (
  stack: readonly ConfigLayer[],
  options: {
    readonly excessKeys: "warn" | "error";
    /** Ids `notify.commands` may name. */
    readonly commandIds?: ReadonlySet<string>;
    /** Built-in and plugin ids a global `commandAliases.custom` binding may target. */
    readonly aliasTargetIds?: ReadonlySet<string>;
    /** Built-in top-level aliases, whose fixed aliases no global `commandAliases` entry may name. */
    readonly builtInAliases?: BuiltInCommandFacts["aliases"];
  },
): Result.Result<
  { readonly config: GlobalConfig; readonly warnings: readonly LandoCommandWarning[] },
  ConfigError
> => {
  const file = stack.find((layer) => layer.layer === "config-file");
  const path = file !== undefined && "file" in file ? file.file : "";
  for (const layer of stack) {
    if ("error" in layer && layer.error !== undefined) {
      return Result.fail(configFileError(layer.error));
    }
  }
  const merged = mergeGlobalConfigSources(stack);
  const tree = merged.tree;
  const warnings = controlCharacterWarnings(stack);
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
  if (options.excessKeys === "warn" && Result.isFailure(strict))
    warnings.push(...unknownKeyWarnings(strict.failure, schemaTree, merged));
  const decoded =
    options.excessKeys === "warn" && Result.isFailure(strict)
      ? Schema.decodeUnknownResult(GlobalConfig)(schemaTree, { errors: "all", reportInput: false })
      : strict;
  const issues: ValidationIssue[] = [...hostIssues];
  const invalidEnvRoots: ValidationIssue[] = [];
  const env = stack.find((layer) => layer.layer === "env");
  for (const key of Object.keys(ROOT_ENV_VARIABLES)) {
    if (env !== undefined && Object.hasOwn(env.tree, key) && !usableRoot(env.tree[key]))
      invalidEnvRoots.push(
        attributeConfigIssue(
          { path: [key], message: "Expected a usable path string.", kind: "value" },
          { layer: env, path: [key] },
        ),
      );
    if (
      typeof tree[key] === "string" &&
      tree[key] !== "" &&
      !usableRoot(tree[key]) &&
      merged.originAt([key]).layer !== env
    )
      issues.push({ path: [key], message: "Expected a usable path string.", kind: "value" });
  }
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
    issues.push(
      ...validationIssuesFromCause(decoded.failure, { input: schemaTree }).filter(
        (issue) =>
          !invalidEnvRoots.some(
            (root) => root.path[0] === issue.path[0] && merged.originAt(issue.path).layer.layer === "env",
          ),
      ),
    );
  else if (decoded.success.hostEvents !== undefined && hostIssues.length === 0)
    issues.push(
      ...hostEventsSemanticIssues(decoded.success.hostEvents),
      ...(options.excessKeys === "error" ? hostEventsShellIssues(decoded.success.hostEvents) : []),
    );
  if (Result.isSuccess(decoded) && decoded.success.router !== undefined) {
    // Equal ports are the fault of whichever source overrides the other.
    const precedence = (key: string) => stack.indexOf(merged.originAt(["router", key]).layer);
    issues.push(
      ...routerPortPairIssues(
        decoded.success.router,
        precedence("httpPort") > precedence("httpsPort") ? "httpPort" : "httpsPort",
      ),
    );
  }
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
    issues.push(...globalCommandAliasIssues(decoded.success.commandAliases, options));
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
  if (issues.length > 0 || rejected.length > 0 || invalidEnvRoots.length > 0)
    return Result.fail(
      globalConfigIssuesError(
        [
          ...issues.map((issue) => attributeConfigIssue(issue, merged.originAt(issue.path))),
          ...invalidEnvRoots,
          ...rejected,
        ],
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
  options?: {
    readonly commandIds?: ReadonlySet<string>;
    readonly aliasTargetIds?: ReadonlySet<string>;
    readonly builtInAliases?: BuiltInCommandFacts["aliases"];
  },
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
