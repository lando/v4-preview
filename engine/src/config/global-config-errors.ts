import { type ConfigLayer, type ConfigOrigin, rejectedEnvSettingIssue } from "@lando/paths/config-sources";
import { ROOT_ENV_VARIABLES } from "@lando/paths/overlay";
import { ConfigError } from "@lando/sdk/errors";
import {
  type ValidationIssue,
  formatValidationIssueLine,
  formatValidationIssuePath,
} from "@lando/sdk/schema";

/** An issue for each variable the environment overlay refused, attributed to that variable. */
export const rejectedEnvIssues = (stack: readonly ConfigLayer[]): ValidationIssue[] =>
  stack.flatMap((layer): ValidationIssue[] =>
    layer.layer === "env" ? layer.rejected.map(rejectedEnvSettingIssue) : [],
  );

export const attributeConfigIssue = (issue: ValidationIssue, origin: ConfigOrigin): ValidationIssue => {
  const { layer } = origin;
  const path = origin.path;
  const key = formatValidationIssuePath(issue.path);
  let source: NonNullable<ValidationIssue["source"]>;
  let fix: string;
  switch (layer.layer) {
    case "config-file":
      source = { layer: layer.layer, file: layer.file, path };
      fix =
        path[0] === "hostEvents"
          ? "Edit hostEvents in config.yml directly or use `lando config edit`."
          : `Run \`lando config unset ${key}\` or \`lando config set ${key} <value>\`.`;
      break;
    case "config-drop-in":
      source = { layer: layer.layer, file: layer.file, path };
      fix = `Edit ${layer.file}.`;
      break;
    case "env": {
      let variable = "LANDO_CONFIG__";
      for (let length = path.length; length >= 0; length -= 1) {
        const found = layer.variables.get(JSON.stringify(path.slice(0, length)));
        if (found !== undefined) {
          variable = found;
          break;
        }
      }
      source = { layer: "env", variable, path };
      fix = `Unset ${variable} or set it to a valid value.`;
      if (
        variable === "LANDO_NETWORK_CA_INJECT_INTO_SERVICES" ||
        variable === "LANDO_NETWORK_PROXY_INJECT_INTO_SERVICES"
      ) {
        fix += ` Set ${variable} to "true" or "false", or unset it.`;
      }
      break;
    }
    case "host":
      source = { layer: "host", path };
      fix = `Fix the \`${key}\` host config option.`;
      break;
    case "default":
      source = { layer: "default", path };
      fix = `Fix the \`${key}\` default config option.`;
      break;
  }
  return { ...issue, source, suggestion: [issue.suggestion, fix].filter(Boolean).join(" ") };
};

export const globalConfigIssuesError = (
  issues: readonly ValidationIssue[],
  file: string,
  cause?: unknown,
): ConfigError => {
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
  const first = issues[0];
  const remediationIssues = issues.filter(
    (issue) =>
      issue.suggestion === undefined ||
      (issue.reason !== "env-conflict" && !Object.hasOwn(ROOT_ENV_VARIABLES, issue.path[0] ?? "")),
  );
  const firstLine =
    first === undefined
      ? "Invalid value."
      : formatValidationIssueLine({
          path: first.path,
          message: /[.!?]$/.test(first.message) ? first.message : `${first.message}.`,
          ...(remediationIssues.includes(first) && first.suggestion !== undefined
            ? { suggestion: first.suggestion }
            : {}),
        });
  const detail = `${firstLine}${issues.length > 1 ? ` (and ${issues.length - 1} more issues)` : ""}`;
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
              (issue) => issue.source?.layer === "config-file" && issue.path[0] !== "hostEvents",
            )
              ? [
                  "Run `lando config validate`, then use `lando config set <key> <value>` / `lando config unset <key>`, or `lando config edit` to repair config.yml.",
                ]
              : []),
          ].join(" "),
    ...(cause === undefined ? {} : { cause }),
  });
};
