import { EnvironmentAssignment, eligibleBindingPath } from "@lando/sdk/landofile";
import type { ConfigLintViolation, ValidationIssue, ValidationIssuePath } from "@lando/sdk/schema";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { Schema } from "effect";
import {
  bareShellParameterName,
  bareShellParameterNames,
  hostEnvMember,
  hostValueRewrite,
} from "./host-env-suggestions.ts";
import {
  authoredEntries,
  authoredNamedLiterals,
  isLocalAuthoredYaml,
  unwrapAuthoredValue,
} from "./lint-authored-literals.ts";
import { attributeLintIssue } from "./lint-source.ts";
import type { SourceDocument } from "./provenance.ts";
import { valueAtPath } from "./validation-suggestions.ts";

const isEnvironmentAssignment = Schema.is(EnvironmentAssignment);

/**
 * Free-form values Compose would interpolate. Only an entire bare `$NAME` warns here: values such
 * as passwords and htpasswd hashes hold `$` legitimately.
 */
const environmentValuePath = (path: ValidationIssuePath): boolean =>
  (path.length === 4 && path[0] === "services" && (path[2] === "environment" || path[2] === "labels")) ||
  (path.length === 5 && path[0] === "services" && path[2] === "build" && path[3] === "args") ||
  (eligibleBindingPath(path) && path[2] !== "creds");

/** Compose service fields that hold a name, reference, or host path, where `$` is never meant literally. */
const serviceTextField = (document: unknown, path: ValidationIssuePath): "text" | "host-path" | undefined => {
  if (path[0] !== "services" || typeof path[1] !== "string") return undefined;
  const [key, entry, leaf, ...rest] = path.slice(2);
  if (rest.length > 0) return undefined;
  const item = typeof entry === "number";
  switch (key) {
    case "image":
    case "user":
    case "working_dir":
    case "platform":
      return entry === undefined ? "text" : undefined;
    case "extra_hosts":
      return entry !== undefined && leaf === undefined ? "text" : undefined;
    case "ports":
      return item && (leaf === undefined || leaf === "published" || leaf === "host_ip") ? "text" : undefined;
    case "build":
      return (entry === "context" || entry === "dockerfile") && leaf === undefined ? "text" : undefined;
    // Lando resolves these host paths from the app root, so a leading `$PWD` means the app directory.
    case "env_file":
      return entry === undefined || (item && leaf === undefined) ? "host-path" : undefined;
    case "volumes": {
      if (!item || (leaf !== undefined && leaf !== "source")) return undefined;
      // A short-form entry names a host path only before its `:`; alone it is a container path.
      const hostPath =
        leaf === undefined
          ? String(valueAtPath(document, path)).includes(":")
          : valueAtPath(document, [...path.slice(0, -1), "type"]) === "bind";
      return hostPath ? "host-path" : "text";
    }
    default:
      return undefined;
  }
};

function* authoredStrings(
  node: unknown,
  path: ValidationIssuePath = [],
): Generator<{ readonly path: ValidationIssuePath; readonly value: string }> {
  const value = unwrapAuthoredValue(node);
  if (typeof value === "string") yield { path, value };
  else for (const [key, child] of authoredEntries(value)) yield* authoredStrings(child, [...path, key]);
}

const READS = {
  host: "your host's value",
  "app-directory": "a path in your app directory",
  both: "a path in your app directory and your host's value",
} as const;

const literalMessage = (names: readonly string[]) => {
  const listed = new Intl.ListFormat("en", { type: "conjunction" }).format(
    names.map((name) => `\`$${name}\``),
  );
  return names.length === 1
    ? `${listed} is literal text here. Lando does not expand it.`
    : `${listed} are literal text here. Lando does not expand them.`;
};

const warning = (
  source: SourceDocument,
  path: ValidationIssuePath,
  names: readonly string[],
  suggestion: string | undefined,
): ConfigLintViolation =>
  attributeLintIssue(
    {
      rule: "landofile.literal-shell-parameter",
      severity: "warning",
      path,
      message: literalMessage(names),
      ...(suggestion === undefined ? {} : { suggestion }),
      source: { file: source.file, layer: source.layer, path },
      coordinateTarget: "value",
    },
    "fragment",
    [source],
  );

const samePath = (left: ValidationIssuePath, right: ValidationIssuePath) =>
  left.length === right.length && left.every((part, index) => part === right[index]);

/**
 * Bare `$NAME` text copied from Compose, which Lando reads literally: a free-form value that is
 * exactly `$NAME`, or a `$NAME` anywhere in a Compose service field that holds a name or path. A
 * value the decode already refuses with the same repair in its suggestion gets no second finding.
 */
export const literalShellParameterWarnings = (
  source: SourceDocument,
  reported: readonly ValidationIssue[],
): readonly ConfigLintViolation[] => {
  if (!isLocalAuthoredYaml(source)) return [];
  const findings: ConfigLintViolation[] = [];
  const add = (path: ValidationIssuePath, names: readonly string[], intent: string, repair?: string) => {
    if (
      repair !== undefined &&
      reported.some((issue) => samePath(issue.path, path) && issue.suggestion?.includes(repair) === true)
    )
      return;
    findings.push(warning(source, path, names, repair && `If you meant ${intent}, write ${repair}.`));
  };
  for (const { path, name: entryName, value } of authoredNamedLiterals(
    source.document,
    environmentValuePath,
  )) {
    const name = bareShellParameterName(value);
    if (name === undefined) continue;
    const expression = hostEnvMember(name);
    const prefix = typeof path.at(-1) === "number" ? `${entryName}=` : "";
    add(
      path,
      [name],
      READS.host,
      expression !== undefined && (prefix === "" || isEnvironmentAssignment(prefix + value))
        ? quoteYamlScalar(prefix + expression)
        : undefined,
    );
  }
  for (const { path, value } of authoredStrings(source.document)) {
    const field = serviceTextField(source.document, path);
    if (field === undefined) continue;
    const names = bareShellParameterNames(value);
    if (names.length === 0) continue;
    const rewrite = hostValueRewrite(value, { hostPath: field === "host-path" });
    add(
      path,
      names,
      rewrite === undefined ? READS.host : READS[rewrite.reads],
      rewrite && quoteYamlScalar(rewrite.text),
    );
  }
  return findings;
};
