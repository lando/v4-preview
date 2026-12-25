import { posix } from "node:path";
import {
  SECRET_FILES_DIRECTORY,
  kernelDirectoryNear,
  reservedSecretFileTarget,
  targetCovers,
} from "@lando/container-runtime/secret-file-targets";
import { DATABASE_FAMILY_ENV_KEYS } from "@lando/sdk/database-creds";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type BoundText,
  type ComposeSecretConfig,
  type LandofileShape,
  type MountPlan,
  SECRET_FILE_MAX_OWNER,
  SECRET_FILE_NAME_PATTERN,
  type SecretFilePlan,
  type SecretFileSource,
  type SecretRef,
  type ServiceConfig,
  type ServicePlan,
  type ValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { parseSecretReference } from "@lando/sdk/secrets";
import type { ServiceTypeResolution } from "@lando/sdk/services";
import { Result } from "effect";
import {
  type MountAuthoringContext,
  bindSource,
  isAppRelativeSource,
  permissionMode,
} from "./authored-mount-entry.ts";
import { plannedContainerDestination } from "./storage.ts";

/** A planned secret file and the service grant that asked for it. */
export interface AuthoredSecretFile {
  readonly plan: SecretFilePlan;
  readonly path: ValidationIssuePath;
}

interface GrantedSecret {
  readonly name: string;
  readonly source: SecretFileSource;
}

export interface SecretIssue {
  readonly path: ValidationIssuePath;
  readonly message: string;
  readonly suggestion: string;
}

const SOURCES = ["content", "file", "environment"] as const;
const DEFAULT_MODE = 0o444;

/** Everything a top-level `secrets` entry can get wrong on its own, before any service names it. */
const definitionIssues = (name: string, secret: ComposeSecretConfig): readonly SecretIssue[] => {
  const path = ["secrets", name];
  const issues: SecretIssue[] = [];
  if (!SECRET_FILE_NAME_PATTERN.test(name))
    issues.push({
      path,
      message: `Invalid secret name ${JSON.stringify(name)}.`,
      suggestion: "Use only letters, digits, dots, underscores, and hyphens in a secret name.",
    });
  if (secret.external === true) {
    issues.push({
      path: [...path, "external"],
      message: `Secret ${name} is external, and Lando does not read secrets from the container engine.`,
      suggestion: `Remove external and set secrets.${name}.content to a secret store reference such as \${secret:NAME}, or use file or environment.`,
    });
    return issues;
  }
  const sources = SOURCES.filter((source) => secret[source] !== undefined);
  if (sources.length !== 1) {
    issues.push({
      path,
      message:
        sources.length === 0
          ? `Secret ${name} has no source.`
          : `Secret ${name} sets ${sources.join(" and ")}.`,
      suggestion: `Set exactly one of content, file, and environment on secrets.${name}.`,
    });
    return issues;
  }
  const { content } = secret;
  if (
    content !== undefined &&
    (typeof content === "string" ||
      content._tag === "RouteText" ||
      (content._tag === "BoundText" && content.parts.every((part) => typeof part === "string")))
  )
    issues.push({
      path: [...path, "content"],
      message: `Secret ${name} has literal content, which Lando would store as plain text.`,
      suggestion: `Use a secret store reference such as \${secret:NAME}, move a local secret to secrets.${name}.file or secrets.${name}.environment, or declare public text under configs.`,
    });
  for (const source of ["file", "environment"] as const)
    if (secret[source]?.trim() === "")
      issues.push({
        path: [...path, source],
        message: `Secret ${name} has an empty ${source}.`,
        suggestion:
          source === "file"
            ? "Set file to a path relative to the app root, or to an absolute host path."
            : "Set environment to the name of a host environment variable.",
      });
  return issues;
};

export const secretDefinitionIssues = (secrets: LandofileShape["secrets"]): readonly SecretIssue[] =>
  Object.entries(secrets ?? {}).flatMap(([name, secret]) => definitionIssues(name, secret));

const planSource = (secret: ComposeSecretConfig, appRoot: string): SecretFileSource | undefined => {
  const { content } = secret;
  if (content !== undefined && typeof content !== "string" && content._tag !== "RouteText")
    return { kind: "value", value: content };
  if (secret.file !== undefined)
    return {
      kind: "file",
      path: AbsolutePath.make(bindSource(secret.file, appRoot)),
      ...(isAppRelativeSource(secret.file) ? { relativeTo: "app" as const } : {}),
    };
  return secret.environment === undefined ? undefined : { kind: "environment", variable: secret.environment };
};

const owner = (value: number | string | undefined): number | undefined => {
  const id = typeof value === "string" ? (/^\d+$/u.test(value) ? Number(value) : Number.NaN) : (value ?? 0);
  return Number.isInteger(id) && id >= 0 && id <= SECRET_FILE_MAX_OWNER ? id : undefined;
};

const permissions = (value: number | string | undefined): number | undefined => {
  const mode = value === undefined ? DEFAULT_MODE : permissionMode(value);
  return mode !== undefined && mode <= 0o777 ? mode : undefined;
};

type Grant = NonNullable<ServiceConfig["secrets"]>[number];

const fileNameFrom = (text: string): string => {
  const name = text.replace(/[^A-Za-z0-9_.-]+/gu, "-");
  return /[A-Za-z0-9]/u.test(name) ? name : "secret";
};

/** A target for a reference that cannot be a file name. */
const suggestedTarget = (id: string): string => {
  const [path = id] = id.split("?");
  return fileNameFrom(path.split("/").slice(-2).join("-"));
};

const hasLayout = ({ source, ...layout }: Grant): boolean => Object.keys(layout).length > 0;

/**
 * How to read `id` from a store in this grant, keeping the fields it already has; undefined when `id`
 * is no valid reference.
 */
const inlineGrant = (id: string, grant: Grant): string | undefined => {
  if (Result.isFailure(parseSecretReference(id))) return undefined;
  const reference = `'\${secret:${id}}'`;
  const target =
    SECRET_FILE_NAME_PATTERN.test(id) || grant.target !== undefined ? undefined : suggestedTarget(id);
  if (hasLayout(grant))
    return `set source to ${reference}${target === undefined ? "" : ` and target to ${target}`}`;
  return target === undefined
    ? `write ${reference}`
    : `write an entry with source: ${reference} and target: ${target}`;
};

/** A secret a grant reads from a store itself. Its name is the reference's id, or its target's file name. */
const inlineSecret = (
  service: string,
  source: SecretRef | BoundText,
  grant: Grant,
  path: ValidationIssuePath,
): GrantedSecret | SecretIssue => {
  if (source._tag === "BoundText")
    return {
      path,
      message: `Service ${service} mixes a secret reference with other text.`,
      suggestion:
        "Write one ${secret:...} reference and nothing else. For text around references, declare a top-level secret with that text as its content and list its name here.",
    };
  const { reference } = source;
  if (SECRET_FILE_NAME_PATTERN.test(reference))
    return { name: reference, source: { kind: "value", value: source } };
  if (grant.target === undefined)
    return {
      path,
      message: `Service ${service} uses secret reference ${reference}, which cannot be a file name.`,
      suggestion: hasLayout(grant)
        ? `Add target: ${suggestedTarget(reference)} to this entry, or another target.`
        : `Give it a target: ${inlineGrant(reference, grant)}.`,
    };
  return { name: fileNameFrom(posix.basename(grant.target)), source: { kind: "value", value: source } };
};

/**
 * The secret a grant asks for: the reference it holds, or the top-level secret it names. A grant whose
 * definition is wrong yields nothing, because `secretDefinitionIssues` reports it once at the definition.
 */
export const grantedSecret = (
  context: Pick<MountAuthoringContext, "appRoot" | "serviceName">,
  definitions: LandofileShape["secrets"],
  grant: Grant,
  path: ValidationIssuePath,
): GrantedSecret | SecretIssue | undefined => {
  const { source: name } = grant;
  if (name === undefined)
    return {
      path,
      message: `Service ${context.serviceName} has a secret without a source.`,
      suggestion:
        "Set source to a ${secret:...} reference, or to the name of an entry under top-level secrets.",
    };
  if (typeof name !== "string") return inlineSecret(context.serviceName, name, grant, path);
  const secret = Object.hasOwn(definitions ?? {}, name) ? definitions?.[name] : undefined;
  if (secret === undefined) {
    const inline = inlineGrant(name, grant);
    const declare = `Declare ${name} under top-level secrets with content, file, or environment`;
    return {
      path,
      message: `Service ${context.serviceName} uses undeclared secret ${name}.`,
      suggestion:
        inline === undefined
          ? `${declare}.`
          : `${SECRET_FILE_NAME_PATTERN.test(name) ? `${declare}, or ${inline}` : `${inline.charAt(0).toUpperCase()}${inline.slice(1)}`} to read it from a secret store.`,
    };
  }
  if (definitionIssues(name, secret).length > 0) return undefined;
  const source = planSource(secret, context.appRoot);
  return source === undefined ? undefined : { name, source };
};

/** A grant's owner and mode, or an issue for each one that cannot be used. */
export const grantPermissions = (
  grant: Grant,
  path: ValidationIssuePath,
): { readonly uid: number; readonly gid: number; readonly mode: number } | readonly SecretIssue[] => {
  const uid = owner(grant.uid);
  const gid = owner(grant.gid);
  const mode = permissions(grant.mode);
  if (uid !== undefined && gid !== undefined && mode !== undefined) return { uid, gid, mode };
  return [
    ...Object.entries({ uid, gid }).flatMap(([key, value]) =>
      value !== undefined
        ? []
        : [
            {
              path: [...path, key],
              message: `Secret ${key} must be a number from 0 to ${SECRET_FILE_MAX_OWNER}.`,
              suggestion: `Set ${key} to a number such as 1000; names cannot be looked up in the image.`,
            },
          ],
    ),
    ...(mode !== undefined
      ? []
      : [
          {
            path: [...path, "mode"],
            message: "Secret mode must be a permission mode between 0000 and 0777.",
            suggestion:
              'Use a leading-zero octal mode such as 0400 in YAML, or a quoted octal string such as "0400".',
          },
        ]),
  ];
};

export const validationError = (
  context: Pick<MountAuthoringContext, "appRoot">,
  issues: readonly SecretIssue[],
) => {
  const [first] = issues;
  return first === undefined
    ? undefined
    : new LandofileValidationError({
        message: first.message,
        remediation: first.suggestion,
        file: context.appRoot,
        issues: issues.map(({ path, message, suggestion }) => validationIssue(path, message, suggestion)),
      });
};

/** Lower a service's `secrets` grants without reading any source. */
export const compileSecretFiles = (
  context: Pick<MountAuthoringContext, "appRoot" | "serviceName">,
  definitions: LandofileShape["secrets"],
  grants: ServiceConfig["secrets"],
): readonly AuthoredSecretFile[] | LandofileValidationError => {
  const files: AuthoredSecretFile[] = [];
  const issues: SecretIssue[] = [];
  for (const [index, grant] of (grants ?? []).entries()) {
    const path = ["services", context.serviceName, "secrets", index];
    const granted = grantedSecret(context, definitions, grant, path);
    if (granted === undefined) continue;
    if ("message" in granted) {
      issues.push(granted);
      continue;
    }
    const { name, source } = granted;
    const target = plannedContainerDestination(
      posix.isAbsolute(grant.target ?? "")
        ? (grant.target ?? "")
        : `${SECRET_FILES_DIRECTORY}/${grant.target ?? name}`,
      context.appRoot,
      grant.target === undefined ? path : [...path, "target"],
    );
    if (target instanceof LandofileValidationError) {
      issues.push(
        ...target.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
          suggestion:
            issue.suggestion ?? `Use an absolute file path, or a path under ${SECRET_FILES_DIRECTORY}.`,
        })),
      );
      continue;
    }
    if (!posix.isAbsolute(grant.target ?? "/") && !targetCovers(SECRET_FILES_DIRECTORY, target)) {
      issues.push({
        path: [...path, "target"],
        message: `Secret ${name} has a relative target that leaves ${SECRET_FILES_DIRECTORY}.`,
        suggestion: `Remove the .. segments, or write the absolute path ${target}.`,
      });
      continue;
    }
    const layout = grantPermissions(grant, path);
    if (!("mode" in layout)) issues.push(...layout);
    const reserved = reservedSecretFileTarget(target);
    const kernel = kernelDirectoryNear(target);
    const duplicate = files.some(
      (file) => targetCovers(file.plan.target, target) || targetCovers(target, file.plan.target),
    );
    if (target !== "/" && kernel !== undefined)
      issues.push({
        path: [...path, "target"],
        message: `Secret ${name} targets ${target}, which the container's own ${kernel} would hide.`,
        suggestion: `Use another file path, such as ${SECRET_FILES_DIRECTORY}/${name}.`,
      });
    else if (reserved !== undefined || target === "/" || targetCovers(target, SECRET_FILES_DIRECTORY))
      issues.push({
        path: [...path, "target"],
        message:
          reserved === undefined
            ? `Secret ${name} cannot replace the directory ${target}.`
            : `Secret ${name} targets ${target}, which Lando reserves for its own files at ${reserved}.`,
        suggestion: `Use another file path, such as ${SECRET_FILES_DIRECTORY}/${name}.`,
      });
    else if (duplicate)
      issues.push({
        path,
        message: `Service ${context.serviceName} has more than one secret at ${target}.`,
        suggestion: "Give each secret its own target.",
      });
    if ("mode" in layout) files.push({ path, plan: { name, target, ...layout, source } });
  }
  return (
    validationError(context, issues) ??
    files.sort((left, right) => (left.plan.target < right.plan.target ? -1 : 1))
  );
};

const mountLabel = (mount: MountPlan): string => {
  if (mount.type === "bind") return mount.role === "app" ? "the app mount" : "a bind mount";
  return mount.type === "volume" ? "a volume" : `${mount.type === "inline" ? "an inline" : "a tmpfs"} mount`;
};

/**
 * A secret file is written into the container's own filesystem. Beneath a bind or a volume it would
 * land in the project or in persistent storage, or be invisible, so only a tmpfs may sit above it.
 */
export const coveredSecretFileError = (
  context: Pick<MountAuthoringContext, "appRoot" | "serviceName">,
  files: readonly AuthoredSecretFile[],
  mounts: readonly MountPlan[],
): LandofileValidationError | undefined =>
  validationError(
    context,
    files.flatMap(({ plan, path }): readonly SecretIssue[] => {
      const { name, target } = plan;
      const suggestion = `Set target to ${SECRET_FILES_DIRECTORY}/${name}, then point the program at that path with its own setting or environment variable.`;
      const covering = mounts.find((mount) => mount.type !== "tmpfs" && targetCovers(mount.target, target));
      if (covering !== undefined)
        return [
          {
            path,
            message: `Secret ${name} targets ${target}, which is inside ${mountLabel(covering)} at ${covering.target}. Lando does not write secrets into mounted files.`,
            suggestion,
          },
        ];
      const empty = mounts.find(
        (mount) =>
          mount.type === "tmpfs" &&
          mount.options?.split(",").includes("notmpcopyup") === true &&
          targetCovers(mount.target, target),
      );
      if (empty !== undefined)
        return [
          {
            path,
            message: `Secret ${name} targets ${target}, but the tmpfs at ${empty.target} sets notmpcopyup, so it starts empty and hides the file.`,
            suggestion: `Remove notmpcopyup from the tmpfs at ${empty.target}, or move the secret's target out of it.`,
          },
        ];
      const nested = mounts.find((mount) => targetCovers(target, mount.target));
      return nested === undefined
        ? []
        : [
            {
              path,
              message: `Secret ${name} targets ${target}, but ${mountLabel(nested)} is at ${nested.target}.`,
              suggestion,
            },
          ];
    }),
  );

const CREDENTIAL_ADVICE: Readonly<Record<string, string>> = {
  password: "creds.password to '${secret:NAME}'",
  rootPassword: "creds.rootPassword to '${secret:NAME}'",
  user: "creds.user",
  database: "creds.database",
};

/** Images refuse or ignore `<X>_FILE` when `<X>` is set, and Lando sets `<X>` on its databases. */
export const credentialFileIssues = (
  service: string,
  environment: ServiceConfig["environment"],
  connection: ServiceTypeResolution["connection"],
): readonly SecretIssue[] => {
  if (connection === undefined) return [];
  return Object.entries<readonly string[]>(DATABASE_FAMILY_ENV_KEYS[connection.family]).flatMap(
    ([field, keys]) =>
      keys.flatMap((key) =>
        environment === undefined || !Object.hasOwn(environment, `${key}_FILE`)
          ? []
          : [
              {
                path: ["services", service, "environment", `${key}_FILE`],
                message: `${key}_FILE conflicts with ${key}, which Lando sets on service ${service}.`,
                suggestion: `Remove ${key}_FILE and set services.${service}.${CREDENTIAL_ADVICE[field] ?? `creds.${field}`}. _FILE variables work on services that are not one of Lando's database types.`,
              },
            ],
      ),
  );
};

export const validateSecretFiles = (
  context: Pick<MountAuthoringContext, "appRoot" | "serviceName">,
  definitions: LandofileShape["secrets"],
  service: ServiceConfig,
  connection: ServiceTypeResolution["connection"],
): readonly LandofileValidationError[] => {
  const compiled = compileSecretFiles(context, definitions, service.secrets);
  const credentials = validationError(
    context,
    credentialFileIssues(context.serviceName, service.environment, connection),
  );
  return [
    ...(compiled instanceof LandofileValidationError ? [compiled] : []),
    ...(credentials === undefined ? [] : [credentials]),
  ];
};

/** Plan field for a service's compiled files, absent when it has none. */
export const plannedSecretFiles = (
  files: readonly AuthoredSecretFile[] | undefined,
): Pick<ServicePlan, "secretFiles"> =>
  files === undefined || files.length === 0 ? {} : { secretFiles: files.map(({ plan }) => plan) };
