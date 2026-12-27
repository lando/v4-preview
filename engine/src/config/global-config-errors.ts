import {
  type ConfigLayer,
  type ConfigOrigin,
  configReferenceLocation,
  rejectedEnvSettingIssue,
} from "@lando/paths/config-sources";
import { ROOT_ENV_VARIABLES } from "@lando/paths/overlay";
import { shellArg } from "@lando/paths/shell-quote";
import { ConfigError } from "@lando/sdk/errors";
import { type ValidationIssue, formatValidationIssuePath } from "@lando/sdk/schema";
import { getAtPath } from "../config-write/dot-path.ts";

const UNKNOWN_KEY_MESSAGE = "Not a config.yml key.";

/** An issue for each variable the environment overlay refused, attributed to that variable. */
export const rejectedEnvIssues = (stack: readonly ConfigLayer[]): ValidationIssue[] =>
  stack.flatMap((layer): ValidationIssue[] =>
    layer.layer === "env" ? layer.rejected.map(rejectedEnvSettingIssue) : [],
  );

/** The variables that set `path`: the nearest one at or above it, otherwise every one below it. */
export const envVariablesAt = (
  layer: Extract<ConfigLayer, { layer: "env" }>,
  path: ReadonlyArray<string | number>,
): { readonly names: readonly string[]; readonly within: ReadonlyArray<string | number> } => {
  for (let length = path.length; length >= 0; length -= 1) {
    const found = layer.variables.get(JSON.stringify(path.slice(0, length)));
    if (found !== undefined) return { names: [found], within: path.slice(length) };
  }
  // `["network"` also starts `["network","proxy"]`, and no other key's path.
  const below = `${JSON.stringify(path).slice(0, -1)},`;
  return {
    names: [...layer.variables].flatMap(([key, name]) => (key.startsWith(below) ? [name] : [])),
    within: [],
  };
};

export const attributeConfigIssue = (
  issue: ValidationIssue,
  origin: ConfigOrigin,
  persistedFileTree?: Record<string, unknown>,
): ValidationIssue => {
  const { layer } = origin;
  const path = origin.path;
  const key = formatValidationIssuePath(issue.path);
  const unknown = issue.kind === "unexpected";
  const removeKey = unknown || issue.kind === "key-name";
  let source: NonNullable<ValidationIssue["source"]>;
  let fix: string;
  switch (layer.layer) {
    case "config-file": {
      source = { layer: layer.layer, file: layer.file, path };
      if (
        persistedFileTree !== undefined &&
        (path.length === 0 || getAtPath(persistedFileTree, path) === undefined)
      ) {
        fix = removeKey
          ? "Correct the key name in the proposed config.yml change."
          : "Correct the setting in the proposed config.yml change.";
        break;
      }
      const target = issue.kind === "key-name" ? "key" : "value";
      const definition = configReferenceLocation(layer.tree, path, target);
      if (definition) {
        const location = persistedFileTree === undefined ? `at line ${definition.line} of` : "in";
        const action = target === "key" ? "Rename or remove" : "Edit";
        fix = `${action} ${formatValidationIssuePath(definition.path)} ${location} ${layer.file} directly (YAML anchor or merge).`;
        break;
      }
      fix =
        path[0] === "hostEvents"
          ? "Edit hostEvents in config.yml directly or use `lando config edit`."
          : removeKey
            ? `Run \`lando config unset ${shellArg(key)}\`.`
            : `Run \`lando config unset ${key}\` or \`lando config set ${key} <value>\`.`;
      break;
    }
    case "config-drop-in":
      source = { layer: layer.layer, file: layer.file, path };
      fix = removeKey ? `Edit ${layer.file} and remove ${key}.` : `Edit ${layer.file}.`;
      break;
    case "env": {
      const { names, within } = envVariablesAt(layer, path);
      const [variable = "LANDO_CONFIG__"] = names;
      source = { layer: "env", variable, path };
      fix = !removeKey
        ? `Unset ${variable} or set it to a valid value.`
        : within.length === 0
          ? `Unset ${names.join(" and ")}.`
          : `Remove ${formatValidationIssuePath(within)} from the JSON in ${variable}.`;
      if (
        variable === "LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT" ||
        variable === "LANDO_SERVICE_DEFAULTS_OUTBOUND_PROXY_INHERIT"
      ) {
        fix += ` Set ${variable} to "true" or "false", or unset it.`;
      }
      break;
    }
    case "host":
      source = { layer: "host", path };
      fix = removeKey ? `Remove \`${key}\` from the host config.` : `Fix the \`${key}\` host config option.`;
      break;
    case "default":
      source = { layer: "default", path };
      fix =
        issue.kind === "key-name"
          ? `Rename or remove \`${key}\` in the default config.`
          : `Fix the \`${key}\` default config option.`;
      break;
  }
  return {
    ...issue,
    ...(unknown && issue.path[0] !== "hostEvents" ? { message: UNKNOWN_KEY_MESSAGE } : {}),
    source,
    suggestion: [issue.suggestion, fix].filter(Boolean).join(" "),
  };
};

export const globalConfigIssuesError = (issues: readonly ValidationIssue[], file: string): ConfigError => {
  const sources = [
    ...new Set(
      issues.map((issue) => {
        const source = issue.source;
        if (source?.layer === "env") return `environment override ${source.variable}`;
        if (source !== undefined && "file" in source) return source.file;
        if (source?.layer === "host") return "host config";
        return source?.layer ?? "default";
      }),
    ),
  ].sort();
  const remediationIssues = issues.filter(
    (issue) =>
      issue.suggestion === undefined ||
      (issue.reason !== "env-conflict" && !Object.hasOwn(ROOT_ENV_VARIABLES, issue.path[0] ?? "")),
  );
  const detail =
    issues.length === 0
      ? "Invalid value."
      : `${issues.length} validation ${issues.length === 1 ? "issue" : "issues"}.`;
  const onlyFile = sources.length === 1 && issues.every((issue) => issue.source?.layer === "config-file");
  return new ConfigError({
    path: file,
    message: onlyFile
      ? `Invalid config file ${file}: ${detail}`
      : `Invalid global configuration (${sources.join(" and ")}): ${detail}`,
    issues,
    remediation:
      remediationIssues.length === 0
        ? "Resolve the reported configuration issues and retry."
        : [
            ...new Set(remediationIssues.map((issue) => issue.suggestion)),
            ...remediationIssues
              .filter((issue) => issue.source?.layer === "env" && issue.reason !== "env-conflict")
              .map(
                (issue) =>
                  `Unset or fix the environment override for ${formatValidationIssuePath(issue.path)}.`,
              ),
            ...(remediationIssues.some(
              (issue) =>
                issue.source?.layer === "config-file" &&
                issue.path[0] !== "hostEvents" &&
                issue.kind !== "key-name",
            )
              ? [
                  "Run `lando config validate`. Use `lando config edit` for anchors or merges; for ordinary settings use `lando config set <key> <value>` or `lando config unset <key>`.",
                ]
              : []),
          ].join(" "),
  });
};
