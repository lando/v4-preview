import { basename, join } from "node:path";
import {
  type AppPlanBase,
  type ConfigLintViolation,
  type EnvironmentValue,
  type LandoCommandWarning,
  type ServiceName,
  clonedServiceParent,
} from "@lando/sdk/schema";
import type { FileStat, FileSystem } from "@lando/sdk/services";
import { type Context, Effect, Result } from "effect";

const PHPUNIT_FILE_NAME = "phpunit.xml";
const PHPUNIT_FALLBACK_FILE_NAME = "phpunit.xml.dist";
/** A PHPUnit configuration larger than this is not inspected. */
const MAX_PHPUNIT_BYTES = 1_048_576;
/**
 * Drupal core's `core/phpunit.xml.dist` declares these names with an empty value
 * as placeholders for values the environment supplies.
 */
const DRUPAL_EMPTY_ENV_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "SIMPLETEST_BASE_URL",
  "SIMPLETEST_DB",
  "BROWSERTEST_OUTPUT_BASE_URL",
  "MINK_DRIVER_CLASS",
  "MINK_DRIVER_ARGS",
  "MINK_DRIVER_ARGS_WEBDRIVER",
]);

type PhpunitEnvShadowWarning = Extract<LandoCommandWarning, { code: "LANDO_PHPUNIT_ENV_SHADOWED" }>;

interface PhpunitEnvEntry {
  readonly name: string;
  readonly forced: boolean;
  readonly empty: boolean;
}

interface PhpunitEnvDeclaration {
  readonly file: string;
  readonly entries: ReadonlyArray<PhpunitEnvEntry>;
}

interface PhpunitEnvShadow {
  readonly service: ServiceName;
  readonly name: string;
  readonly file: string;
  readonly message: string;
  readonly remediation: string;
}

interface XmlTag {
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly end: number;
}

const isSpace = (char: string): boolean => char === " " || char === "\t" || char === "\n" || char === "\r";

const isPhpServiceType = (type: string): boolean => type.startsWith("php:");

export const planHasPhpService = (plan: Pick<AppPlanBase, "services">): boolean =>
  Object.values(plan.services).some((service) => isPhpServiceType(service.type));

/** The five entities XML defines for attribute values. */
const decodeXmlAttribute = (value: string): string =>
  value.replace(/&(amp|lt|gt|quot|apos);/gu, (_match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return `&${entity};`;
    }
  });

/**
 * Reads one tag from `start`, skipping quoted values so a `>` or `/` inside an
 * attribute cannot end it. Returns undefined for malformed markup.
 */
const readTag = (xml: string, start: number): XmlTag | undefined => {
  let index = start + 1;
  const closing = xml[index] === "/";
  if (closing) index += 1;
  const nameMatch = /^[A-Za-z_][A-Za-z0-9_.:-]*/u.exec(xml.slice(index));
  if (nameMatch === null) return undefined;
  const name = nameMatch[0];
  index += name.length;
  const attributes = new Map<string, string>();
  while (index < xml.length) {
    while (isSpace(xml[index] ?? "")) index += 1;
    const char = xml[index];
    if (char === undefined) return undefined;
    if (char === ">") return { closing, selfClosing: false, name, attributes, end: index + 1 };
    if (char === "/") {
      index += 1;
      while (isSpace(xml[index] ?? "")) index += 1;
      if (xml[index] !== ">") return undefined;
      return { closing, selfClosing: true, name, attributes, end: index + 1 };
    }
    if (closing) return undefined;
    const attributeMatch = /^[A-Za-z_][A-Za-z0-9_.:-]*/u.exec(xml.slice(index));
    if (attributeMatch === null) return undefined;
    const attributeName = attributeMatch[0];
    index += attributeName.length;
    while (isSpace(xml[index] ?? "")) index += 1;
    if (xml[index] !== "=") return undefined;
    index += 1;
    while (isSpace(xml[index] ?? "")) index += 1;
    const quote = xml[index];
    if (quote !== '"' && quote !== "'") return undefined;
    const valueEnd = xml.indexOf(quote, index + 1);
    if (valueEnd === -1) return undefined;
    attributes.set(attributeName, decodeXmlAttribute(xml.slice(index + 1, valueEnd)));
    index = valueEnd + 1;
  }
  return undefined;
};

/**
 * The `<env>` entries a PHPUnit configuration declares inside `<phpunit><php>`.
 * Comments and CDATA are inert, an `<env>` without a `value` attribute declares
 * nothing, an explicit empty value declares a placeholder unless it is one of
 * Drupal's environment-supplied names, and malformed markup declares nothing.
 */
const phpunitEnvEntries = (xml: string): ReadonlyArray<PhpunitEnvEntry> | undefined => {
  const stack: string[] = [];
  const entries = new Map<string, PhpunitEnvEntry>();
  let sawRoot = false;
  let index = 0;
  while (index < xml.length) {
    const open = xml.indexOf("<", index);
    if (open === -1) break;
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end === -1) return undefined;
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open + 9);
      if (end === -1) return undefined;
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<?", open)) {
      const end = xml.indexOf("?>", open + 2);
      if (end === -1) return undefined;
      index = end + 2;
      continue;
    }
    if (xml.startsWith("<!", open)) {
      const end = xml.indexOf(">", open + 2);
      if (end === -1) return undefined;
      index = end + 1;
      continue;
    }
    const tag = readTag(xml, open);
    if (tag === undefined) return undefined;
    index = tag.end;
    if (tag.closing) {
      if (stack.pop() !== tag.name) return undefined;
      continue;
    }
    if (stack.length === 0) {
      if (sawRoot || tag.name !== "phpunit") return undefined;
      sawRoot = true;
    }
    if (tag.name === "env" && stack.length === 2 && stack[0] === "phpunit" && stack[1] === "php") {
      const name = tag.attributes.get("name");
      const value = tag.attributes.get("value");
      if (name !== undefined && name.length > 0 && value !== undefined) {
        const empty = value.length === 0;
        if (!empty || !DRUPAL_EMPTY_ENV_PLACEHOLDERS.has(name)) {
          entries.set(name, {
            name,
            forced: (tag.attributes.get("force") ?? "") === "true",
            empty,
          });
        }
      }
    }
    if (!tag.selfClosing) stack.push(tag.name);
  }
  return sawRoot && stack.length === 0 ? [...entries.values()] : undefined;
};

const readSelectedPhpunitFile = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  file: string,
  stat: FileStat,
) {
  if (!stat.isFile || stat.size > MAX_PHPUNIT_BYTES) return undefined;
  const text = yield* fileSystem.readText(file).pipe(Effect.result);
  if (Result.isFailure(text)) return undefined;
  const entries = phpunitEnvEntries(text.success);
  return entries === undefined ? undefined : ({ file, entries } satisfies PhpunitEnvDeclaration);
});

/**
 * The selected PHPUnit configuration, or none. `phpunit.xml.dist` is read only
 * when `phpunit.xml` is absent; an unreadable or invalid selected file reports
 * nothing and does not fall back.
 */
export const readPhpunitEnv = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  appRoot: string,
) {
  const primary = join(appRoot, PHPUNIT_FILE_NAME);
  const primaryStat = yield* fileSystem.stat(primary).pipe(Effect.result);
  if (Result.isSuccess(primaryStat))
    return yield* readSelectedPhpunitFile(fileSystem, primary, primaryStat.success);
  if (primaryStat.failure._tag !== "FileNotFoundError") return undefined;
  const fallback = join(appRoot, PHPUNIT_FALLBACK_FILE_NAME);
  const fallbackStat = yield* fileSystem.stat(fallback).pipe(Effect.result);
  if (Result.isFailure(fallbackStat)) return undefined;
  return yield* readSelectedPhpunitFile(fileSystem, fallback, fallbackStat.success);
});

const shadowMessage = (service: ServiceName, entry: PhpunitEnvEntry, file: string): string => {
  const subject = entry.empty ? `${entry.name} to an empty value` : entry.name;
  return entry.forced
    ? `${file} forces ${subject} for tests, but services.${service} also sets it in the container environment, and PHP keeps the container's value in $_SERVER, which Laravel and other frameworks read before getenv().`
    : `${file} sets ${subject} for tests, but services.${service} sets it in the container environment, where it wins, so tests read the container's value.`;
};

const shadowRemediation = (
  service: ServiceName,
  entry: PhpunitEnvEntry,
  file: string,
  value: EnvironmentValue,
): string => {
  if (typeof value === "string")
    return `Move ${entry.name} into services.${service}.dotenv.values, which Lando writes to .env where ${file} overrides it, or remove it from the service's environment.`;
  switch (value._tag) {
    case "SecretRef":
    case "BoundText":
      return `Remove ${entry.name} from services.${service}.environment, or stop declaring it in ${file}; Lando can't write a secret value into .env.`;
    case "RouteText":
      return `Remove ${entry.name} from services.${service}.environment, or stop declaring it in ${file}; Lando can't write that value into .env.`;
  }
};

/**
 * One shadow per (authored PHP service, name) the service also sets in its container
 * environment. Planner-made companions inherit their parent's environment, so they
 * would only repeat the parent's finding under a key the author never wrote.
 */
const selectPhpunitEnvShadows = (
  plan: Pick<AppPlanBase, "services">,
  declaration: PhpunitEnvDeclaration,
): ReadonlyArray<PhpunitEnvShadow> => {
  const file = basename(declaration.file);
  return Object.values(plan.services).flatMap((service) => {
    if (!isPhpServiceType(service.type) || clonedServiceParent(service) !== undefined) return [];
    return declaration.entries.flatMap((entry) => {
      if (!Object.hasOwn(service.environment, entry.name)) return [];
      const value = service.environment[entry.name];
      if (value === undefined) return [];
      return [
        {
          service: service.name,
          name: entry.name,
          file: declaration.file,
          message: shadowMessage(service.name, entry, file),
          remediation: shadowRemediation(service.name, entry, file, value),
        },
      ];
    });
  });
};

export const selectPhpunitEnvWarnings = (
  plan: Pick<AppPlanBase, "services">,
  declaration: PhpunitEnvDeclaration,
): ReadonlyArray<PhpunitEnvShadowWarning> =>
  selectPhpunitEnvShadows(plan, declaration).map((shadow) => ({
    code: "LANDO_PHPUNIT_ENV_SHADOWED",
    message: shadow.message,
    remediation: shadow.remediation,
    context: { service: shadow.service, name: shadow.name, file: shadow.file },
  }));

export const selectPhpunitEnvLintViolations = (
  plan: Pick<AppPlanBase, "services">,
  declaration: PhpunitEnvDeclaration,
): ReadonlyArray<ConfigLintViolation> =>
  selectPhpunitEnvShadows(plan, declaration).map((shadow) => ({
    rule: "service.phpunit-env",
    severity: "warning",
    path: ["services", shadow.service, "environment", shadow.name],
    message: shadow.message,
    suggestion: shadow.remediation,
    scopes: ["effective"],
  }));
