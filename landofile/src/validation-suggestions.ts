import {
  VARIANT_EXCLUDED_FIELDS,
  composeServiceDispositions,
  composeTopLevelDispositions,
  inertLandofilePath,
  isLandofileOverride,
  isPlainRecord,
  landofilePolicyPath,
} from "@lando/sdk/landofile";
import {
  COMPOSE_TOP_LEVEL_KEYS,
  GlobalConfig,
  InstallationRouterConfig,
  LandofileShape,
  type SchemaIssueLeaf,
  ServiceConfig,
  type ValidationIssue,
  type ValidationIssuePath,
  formatValidationIssuePath,
  schemaIssueLeaves,
} from "@lando/sdk/schema";
import { yamlMappingKeyText } from "@lando/sdk/yaml";
import { Predicate, Schema, SchemaAST, type SchemaIssue } from "effect";
import { bareShellParameterSuggestion, hostEnvMember } from "./host-env-suggestions.ts";
import { deferredTemplateCause, planTimeTemplateSuggestion } from "./plan-time-template-issues.ts";
import { exactSecretReferenceId } from "./secret-reference.ts";

const SERVICE_KEYS = [...Object.keys(ServiceConfig.fields), "working_dir", "env_file", "depends_on"];
const MISPLACED_COMPOSE_SURFACE_REMEDIATION = {
  profiles:
    'The top-level key "profiles" is not a Compose top-level key; profiles is a service-level key. Split profile-specific config into separate Landofile fragments and select them with includes: instead.',
  extensions:
    'The top-level key "extensions" is not a Compose key. Use an x-* top-level extension or move provider-specific data under providers.<provider-id>.',
} as const;
const isMisplacedComposeSurfaceKey = (
  key: string,
): key is keyof typeof MISPLACED_COMPOSE_SURFACE_REMEDIATION =>
  Object.hasOwn(MISPLACED_COMPOSE_SURFACE_REMEDIATION, key);

export const valueAtPath = (value: unknown, path: ValidationIssuePath): unknown => {
  const unwrap = (entry: unknown): unknown => (isLandofileOverride(entry) ? unwrap(entry.value) : entry);
  let current = unwrap(value);
  for (const key of path) {
    if (Array.isArray(current) && typeof key === "number") current = unwrap(current[key]);
    else if (isPlainRecord(current)) current = unwrap(current[String(key)]);
    else return undefined;
  }
  return current;
};

// A value under an inert field is data, so no expression-based repair applies to it.
const expressionSiteValue = (value: unknown, path: ValidationIssuePath): unknown =>
  inertLandofilePath(path) ? undefined : valueAtPath(value, path);

// Text an expression produced is data too: only a value its author wrote as it stands gets the
// literal-text repair.
const literalSiteValue = (
  value: unknown,
  path: ValidationIssuePath,
  authoredValueAt: AuthoredValueAt | undefined,
): unknown => {
  const effective = expressionSiteValue(value, path);
  return authoredValueAt === undefined || authoredValueAt(path) === effective ? effective : undefined;
};

const DATABASE_SERVICE_TYPES = ["mysql", "mariadb", "postgres", "mongodb", "mssql"];

/**
 * Where a service type reads what people write as a service-level `database` or `password`.
 * A type that reads neither gets no pointer, and the suggestion never repeats the authored value.
 */
const SERVICE_KEY_HOMES: Readonly<
  Record<
    string,
    { readonly byType: ReadonlyArray<readonly [string, ReadonlyArray<string>]>; readonly anyType: string }
  >
> = {
  database: {
    byType: [
      ["creds.database", DATABASE_SERVICE_TYPES],
      ["bucket", ["minio"]],
    ],
    anyType: "Database services read creds.database, and MinIO reads bucket.",
  },
  password: {
    byType: [["creds.password", [...DATABASE_SERVICE_TYPES, "redis", "phpmyadmin"]]],
    anyType: "Services that take a password read creds.password.",
  },
};

const unwrapOverride = (node: unknown): unknown => (isLandofileOverride(node) ? node.value : node);

const serviceKeyHomeSuggestion = (path: ValidationIssuePath, parsed: unknown): string | undefined => {
  const homes = path.length === 3 && path[0] === "services" ? SERVICE_KEY_HOMES[String(path[2])] : undefined;
  if (homes === undefined) return undefined;
  const key = String(path[2]);
  const services = unwrapOverride(valueAtPath(parsed, ["services"]));
  const service = isPlainRecord(services) ? unwrapOverride(services[String(path[1])]) : undefined;
  const type = isPlainRecord(service) ? unwrapOverride(service.type) : undefined;
  // A layer may set the key without the type; say where each kind of service reads it.
  if (typeof type !== "string") return `"${key}" is not a service-level key. ${homes.anyType}`;
  const typeId = type.split(":", 1)[0] ?? type;
  const home = homes.byType.find(([, types]) => types.includes(typeId));
  return home === undefined ? undefined : `Use ${home[0]} instead: "${key}" is not a service-level key.`;
};

const CONFIGS_SUGGESTION =
  "configs takes a list of Compose config names. To give the service its own server, dir, or php config file, use configFiles.";
const CONFIG_FILES_SUGGESTION =
  "configFiles takes server, dir, or php, each a path in your app. To mount a Compose config by name, use configs.";

/** `configs` and `configFiles` differ by a few letters, so each one's shape error names the other. */
const configFilesSuggestion = (path: ValidationIssuePath, parsed: unknown): string | undefined => {
  if (path[0] !== "services") return undefined;
  if (path[2] === "configFiles" && path.length <= 4) return CONFIG_FILES_SUGGESTION;
  return path[2] === "configs" && path.length === 3 && isPlainRecord(valueAtPath(parsed, path))
    ? CONFIGS_SUGGESTION
    : undefined;
};

// `services.<name>.build.<app|prepare>.sources` or `services.<name>.build.<app|prepare>.<index>.sources`.
const isAppStepSources = (path: ValidationIssuePath): boolean =>
  path[0] === "services" &&
  path[2] === "build" &&
  (path[3] === "app" || path[3] === "prepare") &&
  path.at(-1) === "sources" &&
  (path.length === 5 || (path.length === 6 && typeof path[4] === "number"));

const APP_STEP_SOURCES_SUGGESTION =
  "Move sources to a build.artifact step, which copies the repository into the image. A build.app step runs in the started container with your SSH agent, so it can run git clone itself.";

const INLINE_MOUNT_KEY_SUGGESTIONS: Readonly<Record<string, string>> = {
  source:
    "Remove source: an inline mount takes its text from content. To mount a host file, use type: bind without content.",
  readOnly: "Remove readOnly: an inline mount is always read-only.",
  createHostPath: "Remove createHostPath: an inline mount has no host path to create.",
  excludes: "Remove excludes: an inline mount is a single file with no paths beneath it.",
  includes: "Remove includes: an inline mount is a single file with no paths beneath it.",
};

/** A key that belongs to another kind of mount, at `services.<name>.mounts.<index>.<key>`. */
const mountKeySuggestion = (authored: ValidationIssuePath, parsed: unknown): string | undefined => {
  const path = landofilePolicyPath(authored);
  if (path.length !== 5 || path[0] !== "services" || path[2] !== "mounts") return undefined;
  const key = String(path[4]);
  const mount = valueAtPath(parsed, authored.slice(0, -1));
  if (!isPlainRecord(mount)) return undefined;
  if (mount.type === "inline")
    return Object.hasOwn(INLINE_MOUNT_KEY_SUGGESTIONS, key) ? INLINE_MOUNT_KEY_SUGGESTIONS[key] : undefined;
  if (key === "content")
    return mount.source === undefined
      ? "Set type: inline to write this text to a read-only file at target."
      : "Remove content to mount source, or set type: inline and remove source to write this text to a read-only file.";
  if (key === "mode")
    return "Remove mode: only a mount with type: inline sets it. A bind mount keeps the permissions of the host file.";
  return undefined;
};

const isServiceArtifactKey = (path: ValidationIssuePath): boolean =>
  path.length === 3 && path[0] === "services" && path[2] === "artifact";

/** Only config.yml may widen what the host forwards. */
const isAgentEnvAllow = (path: ValidationIssuePath): boolean => {
  const [section, key, ...rest] = landofilePolicyPath(path);
  return section === "agentEnv" && key === "allow" && rest.length === 0;
};

const AGENT_ENV_ALLOW_SUGGESTION =
  "Remove allow. A Landofile can only hold variables back with deny. To forward more, set agentEnv.allow in config.yml.";

/** Settings only config.yml holds, by dotted name. */
const MACHINE_SETTINGS = new Map<string, Schema.Top>([
  ...Object.entries(GlobalConfig.fields).filter(
    ([name]) => !Object.hasOwn(LandofileShape.schema.fields, name),
  ),
  ...Object.entries(InstallationRouterConfig.fields).map(
    ([name, schema]) => [`router.${name}`, schema] as const,
  ),
]);

/** Callers pass keys a Landofile refuses. */
const machineSettingSuggestion = (path: ValidationIssuePath, parsed: unknown): string | undefined => {
  const setting = landofilePolicyPath(path).join(".");
  const schema = MACHINE_SETTINGS.get(setting);
  if (schema === undefined) return undefined;
  const authored = valueAtPath(parsed, path);
  const isBlock = SchemaAST.isObjects(schema.ast) || isPlainRecord(authored);
  // Any other value could hold a secret, so only a boolean the setting takes is repeated.
  const value = Predicate.isBoolean(authored) && Schema.is(schema)(authored) ? authored : "<value>";
  return [
    `Remove ${setting}. It is a setting for this machine, shared by every app. To change it, run \`lando config set ${isBlock ? `${setting}.<setting>` : setting} ${value}\`.`,
    ...(Object.hasOwn(ServiceConfig.fields, setting)
      ? [`To set it for one service, use services.<name>.${setting}.`]
      : []),
  ].join(" ");
};

/** What to write when one of a service's `tls` settings has the wrong form. */
const SERVICE_TLS_FORMS: ReadonlyMap<string, string> = new Map([
  [
    "tls",
    "Write tls as a block. Set tls.cert to true or false for this service's own certificate, and list CAs it trusts under tls.ca.certs.",
  ],
  ["tls.cert", "Set cert to true, false, or a block with file and key."],
  ["tls.ca", "Write ca as a block, with the CA certificates this service trusts listed under certs."],
  ["tls.ca.certs", "Write certs as a list with one entry for each CA certificate."],
]);

const serviceTlsSuggestion = (path: ValidationIssuePath): string | undefined => {
  const [section, _name, ...setting] = landofilePolicyPath(path);
  return section === "services" ? SERVICE_TLS_FORMS.get(setting.join(".")) : undefined;
};

const SERVICE_ARTIFACT_SUGGESTION =
  'Use image: for an existing image, build.context/build.dockerfile or build.dockerfile_inline to build from a Dockerfile, or build.artifact to add build steps. "artifact" is not a service-level key.';

const composeSuggestedFix = (issue: SchemaIssueLeaf): string | undefined => {
  if (issue.path[0] === "services" && issue.path.length > 2) {
    const servicePath = issue.path.slice(2).map(String);
    const entry = Object.entries(composeServiceDispositions).find(([pattern, disposition]) => {
      const segments = pattern.split(".");
      return (
        disposition.disposition === "rejected" &&
        segments.length === servicePath.length &&
        segments.every((segment, index) => segment === "*" || segment === servicePath[index])
      );
    });
    return entry?.[1].remediation;
  }
  if (issue.path.length !== 1) return undefined;
  const key = String(issue.path[0]);
  switch (issue._tag) {
    case "Unexpected": {
      const disposition = composeTopLevelDispositions[key];
      if (disposition?.disposition === "rejected") return disposition.remediation;
      return isMisplacedComposeSurfaceKey(key) ? MISPLACED_COMPOSE_SURFACE_REMEDIATION[key] : undefined;
    }
    case "Type":
      if (issue.message.startsWith("Expected undefined")) return undefined;
      if (key === "name") return "Set a name, or remove `name:` to use the name of the app's folder.";
      if (COMPOSE_TOP_LEVEL_KEYS.some((accepted) => accepted === key) || key.startsWith("x-")) {
        return `The top-level Compose key "${key}" is accepted, but this value does not match Lando's supported schema-backed subset. Use only the supported shape for ${key}.`;
      }
      return undefined;
    case "Missing":
      return undefined;
    default:
      return issue._tag satisfies never;
  }
};

const reasonSuggestion = (
  issue: SchemaIssueLeaf,
  path: ValidationIssuePath,
  parsed: unknown,
): string | undefined => {
  const key = path.at(-1);
  switch (issue.reason) {
    case "environment.bare-entry": {
      const entry = valueAtPath(parsed, path);
      if (typeof entry !== "string" || entry === "" || exactSecretReferenceId(entry) !== undefined) {
        return "Write KEY=value with an explicit name and value.";
      }
      const host = hostEnvMember(entry);
      return host === undefined
        ? `Write ${JSON.stringify(`${entry}=`)} with an explicit value after =.`
        : `Write ${JSON.stringify(`${entry}=${host}`)} to read the host value, or supply a literal value after =.`;
    }
    case "environment.empty-name":
    case "environment.reserved-name":
      return typeof key === "number"
        ? "Choose a name and write KEY=value."
        : "Choose a name and write KEY: value.";
    case "environment.equals-in-name":
      return "Rename the key without =. A value may contain =, as in KEY: a=b.";
    case "environment.null-value": {
      if (typeof key !== "string") return undefined;
      const host = hostEnvMember(key);
      return `Write ${yamlMappingKeyText(key, "")}: "" for a literal empty value.${host === undefined ? "" : ` Use ${host} to read the host value.`}`;
    }
    case "key.renamed":
      return issue.suggestion;
    case "build.unsupported-key":
      return "Remove the unsupported build key.";
    case "build.dockerfile-conflict":
      return "Keep exactly one of dockerfile and dockerfile_inline.";
    case "build.empty":
      return "Add an image-build key such as context. Only remove build or use build scripts alone if type or image defines the service.";
    case "build.git-locator":
      return "Write the repository's plain HTTPS or SSH clone URL, or its absolute path on your machine.";
    case "build.git-credentials":
      return "Remove the credentials from the locator, including a user@ part such as the one Bitbucket or Azure DevOps clone URLs carry, and let host Git sign in: use an SSH URL with your key loaded in your SSH agent, or store HTTPS credentials in your Git credential helper.";
    case "build.git-relative-path":
      return "Use the repository's absolute path on your machine, or a remote URL.";
    default:
      return undefined;
  }
};

/** The authored value behind an effective path, when the caller can trace it to its source. */
type AuthoredValueAt = (path: ValidationIssuePath) => unknown;

const suggestionForLeaf = (
  issue: SchemaIssueLeaf,
  parsed: unknown,
  authoredValueAt: AuthoredValueAt | undefined,
): string | undefined => {
  const path = issue.path.map((segment) => (typeof segment === "number" ? segment : String(segment)));
  const repair = reasonSuggestion(issue, path, parsed);
  if (repair !== undefined || issue.kind === "key-name") return repair ?? issue.suggestion;
  const formatted = formatValidationIssuePath(path);
  const key = issue.path.at(-1);
  switch (issue._tag) {
    case "Unexpected":
      return (
        (isAppStepSources(path) ? APP_STEP_SOURCES_SUGGESTION : undefined) ??
        (isAgentEnvAllow(path) ? AGENT_ENV_ALLOW_SUGGESTION : undefined) ??
        machineSettingSuggestion(path, parsed) ??
        (isServiceArtifactKey(path) ? SERVICE_ARTIFACT_SUGGESTION : undefined) ??
        serviceKeyHomeSuggestion(path, parsed) ??
        configFilesSuggestion(path, parsed) ??
        mountKeySuggestion(path, parsed) ??
        composeSuggestedFix(issue) ??
        issue.suggestion ??
        `Remove the unknown key${key === undefined ? "" : ` "${String(key)}"`}; it is not part of the canonical Landofile schema.`
      );
    case "Missing":
      return `Add the required "${key === undefined ? formatted : String(key)}" field.`;
    case "Type":
      return (
        (formatted === "recipe" && typeof valueAtPath(parsed, path) === "string"
          ? "Remove the recipe line. If you want to scaffold from a recipe, `lando init` writes the recipe block."
          : undefined) ??
        issue.suggestion ??
        bareShellParameterSuggestion(literalSiteValue(parsed, path, authoredValueAt), path) ??
        planTimeTemplateSuggestion(expressionSiteValue(parsed, path)) ??
        (issue.reason === "image.invalid-reference"
          ? 'Use a lowercase repository name with an optional :tag or @digest, such as "nginx:1.27" or "ghcr.io/org/app:latest".'
          : undefined) ??
        configFilesSuggestion(path, parsed) ??
        serviceTlsSuggestion(path) ??
        (formatted === "sshAgent.socket"
          ? "Set sshAgent.socket to a string containing the host SSH-agent socket path, or omit it for automatic discovery."
          : undefined) ??
        composeSuggestedFix(issue)
      );
    default:
      return issue._tag satisfies never;
  }
};

export const forbiddenVariantKey = (key: (typeof VARIANT_EXCLUDED_FIELDS)[number]) => {
  const message = `A variant cannot declare ${key}.`;
  switch (key) {
    case "variants":
      return { message, suggestion: "Add a separate entry to the top-level variants list." };
    case "includes":
      return {
        message,
        suggestion: "Declare the include at the top level and put when on the include entry.",
      };
    case "name":
    case "lando":
    case "recipe":
      return { message, suggestion: `Declare ${key} at the top level of a root Landofile instead.` };
    default:
      return key satisfies never;
  }
};

export const excludedVariantField = (path: readonly PropertyKey[]) =>
  path.length === 4 && path[0] === "variants" && typeof path[1] === "number" && path[2] === "config"
    ? VARIANT_EXCLUDED_FIELDS.find((key) => key === path[3])
    : undefined;

export const landofileIssuesFromSchema = (
  issue: SchemaIssue.Issue,
  parsed: unknown,
  options: { readonly authoredValueAt?: AuthoredValueAt; readonly renamedKeys?: "none" } = {},
): readonly ValidationIssue[] =>
  schemaIssueLeaves(issue, [], {
    ...(options.renamedKeys === undefined ? {} : { renamedKeys: options.renamedKeys }),
    extraAllowedKeys: (path) => (path[0] === "services" && path.length >= 3 ? SERVICE_KEYS : []),
    input: parsed,
  }).map((leaf) => {
    const path = leaf.path.map((segment) => (typeof segment === "number" ? segment : String(segment)));
    const excluded = excludedVariantField(path);
    if (excluded !== undefined) return { path, ...forbiddenVariantKey(excluded) };
    const deferred = deferredTemplateCause(leaf, expressionSiteValue(parsed, path));
    const suggestion = deferred?.suggestion ?? suggestionForLeaf(leaf, parsed, options.authoredValueAt);
    const key = path.at(-1);
    const message =
      typeof key === "string" && leaf.reason === "environment.null-value"
        ? `For environment key ${JSON.stringify(key)}, supply a concrete value; use an empty string for an empty value.`
        : (deferred?.message ?? leaf.message);
    return {
      path,
      message,
      ...(leaf.kind === undefined ? {} : { kind: leaf.kind }),
      ...(leaf.reason === undefined ? {} : { reason: leaf.reason }),
      ...(suggestion === undefined ? {} : { suggestion }),
    };
  });
