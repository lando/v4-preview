/**
 * Options the Lando 3 service builders read from a service beside `overrides`.
 * Every API 3 service passed through one base builder, so most of these worked on any type.
 */
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { CATALOG, catalogTypeId, isLando3Builder } from "./catalog.ts";
import { serviceCursor } from "./claims.ts";
import { lowerComposeFields } from "./compose-fields.ts";
import { volumeSource, volumeTarget } from "./compose-volume-entries.ts";
import { equal } from "./layer-delta-values.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  asList,
  emptyPatch,
  isAppMountDisabled,
  mergePatches,
} from "./lowering-contract.ts";
import { BUILDER_INTERNALS } from "./model.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { rewrittenServiceKey } from "./service-diagnostics.ts";

/** Builders that ran `command` in a shell, and a list of them one after the other. */
const SHELL_BUILDERS = ["node", "python", "ruby", "go", "dotnet", "solr"];
/** Builders that gave `command` to Compose, which runs one program with its arguments. */
const COMPOSE_BUILDERS = ["php", "phpmyadmin"];
const APP_BUILDERS = ["php", "node", "python", "ruby", "dotnet"];

/** Options only these builders read; every other catalog type ignored them. */
const READ_BY: Readonly<Record<string, readonly string[]>> = {
  volumes: APP_BUILDERS,
  image: ["php"],
  path: [...APP_BUILDERS, "mssql"],
  dataDir: ["solr"],
  command: [...SHELL_BUILDERS, ...COMPOSE_BUILDERS],
};

/** `command` for the types whose Lando 4 setting takes it the way Lando 3 did, once a list is one script. */
export const shellCommand = (type: string, command: unknown): unknown =>
  SHELL_BUILDERS.includes(type) && Array.isArray(command) ? command.join(" && ") : command;
export const isShellCommand = (type: string): boolean =>
  SHELL_BUILDERS.includes(type) || !isLando3Builder(type);

/** Whether a type Lando 3 shipped had no use for the option. */
const ignoredByBuilder = (type: string, key: string): boolean =>
  Object.hasOwn(READ_BY, key) &&
  isLando3Builder(type) &&
  READ_BY[key]?.includes(catalogTypeId(type.split(":")[0] ?? type)) === false;

const SYSTEM_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
/** The PATH each builder set. An authored `path` replaced its entries by position. */
export const LANDO3_PATH: Readonly<Record<string, readonly string[]>> = {
  php: ["/app/vendor/bin", "/app/bin", ...SYSTEM_PATH, "/var/www/.composer/vendor/bin", "/helpers"],
  node: ["/app/node_modules/.bin", "/var/www/.npm-global/bin", ...SYSTEM_PATH],
  python: ["/var/www/.local/bin", ...SYSTEM_PATH],
  ruby: [...SYSTEM_PATH.slice(0, 2), "/usr/local/bundle/bin", ...SYSTEM_PATH.slice(2)],
  dotnet: SYSTEM_PATH,
  mssql: [...SYSTEM_PATH, "/opt/mssql-tools/bin", "/opt/mssql-tools18/bin"],
};

/** What an option without a Lando 4 setting did, and what to do instead. */
const DROPPED: Readonly<Record<string, readonly [string, string]>> = {
  scripts: [
    "Lando 3 mounted these files at /scripts and ran them every time the container started.",
    "Run each script from a post-start event, or from build.app if once per build is enough.",
  ],
  working_dir: [
    "Lando 3 ran this service's tooling from here. The service itself still started in its own directory.",
    "Set dir on the tooling tasks that need it.",
  ],
  dataHome: [
    "This named the volume Lando 3 kept /var/www in. Lando 4 names its volumes itself.",
    "Remove dataHome.",
  ],
  dataDir: [
    "This was where Lando 3 mounted the data volume in the container.",
    "To keep files at another path, mount a named volume there under volumes.",
  ],
  refreshCerts: [
    "Lando 3 updated the container's CA certificates every time it started.",
    "If the service needs it, run update-ca-certificates from a post-start event.",
  ],
  info: [
    "Lando 3 added these values to lando info.",
    "Remove info. Lando 4 has no setting for extra values.",
  ],
  supported: [
    "Lando 3 accepted each version listed here beside the ones it supported.",
    "Choose a version Lando 4 supports, or set the image to run.",
  ],
  supportedIgnore: [
    "This made Lando 3 accept any version.",
    "Choose a version Lando 4 supports, or set the image to run.",
  ],
  pinPairs: [
    "Lando 3 ran the image listed here for the service's version.",
    "Set that image on the service.",
  ],
};

const isRelativeBind = (entry: unknown): boolean => {
  const source = volumeSource(entry);
  if (source === undefined) return false;
  // The short form reads any other bare word as a volume name.
  return typeof entry === "string" ? source.startsWith(".") : !/^(?:[/~$\\]|[A-Za-z]:)/u.test(source);
};

const lowerVolumes = (
  service: V4Wire,
  ctx: ServiceLoweringContext,
  overrides: readonly unknown[],
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  if (!Array.isArray(service.volumes))
    return {
      patch: {},
      diagnostics: [
        cursor.dropTree(
          ["volumes"],
          "Lando 3 read volumes on this service only as a list.",
          "List each mount under volumes.",
        ),
      ],
    };
  const authored: readonly unknown[] = service.volumes;
  const lowered = lowerComposeFields({ volumes: authored }, ctx, { basePath: [] });
  const entries = asList(lowered.patch.volumes);
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const kept = entries.filter((entry, index) => {
    const target = volumeTarget(entry);
    if (isRelativeBind(authored[index])) {
      diagnostics.push(
        cursor.dropTree(
          ["volumes", index],
          "Lando 3 read this relative source from its own directory under ~/.lando/compose, not from your app, so it was left out.",
          target === "/app" && !isAppMountDisabled(service)
            ? "Nothing to set if you meant your app: Lando 4 mounts it at /app."
            : `If you meant a path in your app, mount it at ${target} under volumes. Lando 4 reads a relative source from the app root.`,
        ),
      );
      return false;
    }
    // Compose keeps the last mount at a target, and Lando 4 accepts only one.
    if (![...entries.slice(index + 1), ...overrides].some((later) => volumeTarget(later) === target))
      return true;
    diagnostics.push(
      cursor.dropTree(
        ["volumes", index],
        `A later entry mounts something else at ${target}, and Lando 3 used that one.`,
        "Nothing to set, unless you meant another path in the container.",
      ),
    );
    return false;
  });
  return mergePatches(lowered, { patch: { volumes: [...kept, ...overrides] }, diagnostics });
};

/** A published port with the one the type's web server has now, where it named the port 80 it had in Lando 3. */
const withWebPort = (entry: unknown, port: number): unknown => {
  if (typeof entry === "string") return entry.replace(/(^|:)80(?=$|\/tcp$)/u, `$1${port}`);
  if (entry === 80) return port;
  const { target, protocol = "tcp" } = mapping(entry);
  return Number(target) === 80 && protocol === "tcp" ? { ...mapping(entry), target: port } : entry;
};

/**
 * These options with `overrides` on top. Lando 3 gave Compose `earlier`, then the options, then `overrides`, and
 * a list kept the entries of all three.
 */
export const lowerBuilderOptions = (
  service: V4Wire,
  type: { readonly id: string; readonly raw: boolean },
  ctx: ServiceLoweringContext,
  { earlier, overrides }: { readonly earlier: LoweringPatch; readonly overrides: LoweringPatch },
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  // The raw types declare app volumes with `volumes`, and their lowerer explains `image`.
  const has = (key: string) =>
    service[key] !== undefined && !(type.raw && (key === "volumes" || key === "image"));
  // PHP behind nginx always ran PHP-FPM.
  const isFpm =
    type.id === "php" &&
    (service.via === undefined
      ? ctx.inherited?.via === "fpm" || ctx.inheritedNginxFrontend !== undefined
      : String(service.via).startsWith("nginx"));
  // A custom tag in Lando 3 could be paired with an app-supplied image.
  const version = typeof service.type === "string" ? service.type.split(":").slice(1).join(":") : "";
  const keepsImage = version !== "" && ctx.serviceFacts[type.id]?.versions.includes(version) === false;
  const isIgnored = (key: string) =>
    (ignoredByBuilder(type.id, key) && !(key === "image" && keepsImage)) || (key === "command" && isFpm);
  const applies = (key: string) => has(key) && !isIgnored(key);

  for (const key of Object.keys(READ_BY))
    if (has(key) && isIgnored(key))
      diagnostics.push(
        cursor.dropTree(
          [key],
          `Lando 3 ignored ${key} on ${type.id}.`,
          `Remove ${key}, or set up what you intended on the generated service.`,
        ),
      );
  for (const [key, [message, remediation]] of Object.entries(DROPPED))
    if (applies(key)) diagnostics.push(cursor.dropTree([key], message, remediation));
  for (const key of BUILDER_INTERNALS)
    if (has(key))
      diagnostics.push(
        cursor.dropTree(
          [key],
          `${key} changed how the Lando 3 plugin built this service. Lando 4 builds it another way.`,
          "Set up the behavior you need on the generated service.",
        ),
      );

  let environment: V4Wire | undefined;
  if (applies("path")) {
    const authored = Array.isArray(service.path) ? service.path : undefined;
    if (authored?.every((entry): entry is string => typeof entry === "string") === true) {
      const defaults = LANDO3_PATH[type.id] ?? SYSTEM_PATH;
      environment = { PATH: [...authored, ...defaults.slice(authored.length)].join(":") };
      diagnostics.push(
        cursor.rewriteTree(
          ["path"],
          "path became the PATH variable. As in Lando 3, its entries replace the default ones by position.",
          "Review PATH under environment in the generated service.",
        ),
      );
    } else
      diagnostics.push(
        cursor.dropTree(
          ["path"],
          "path must be a list of directories to convert.",
          "Set PATH under environment in the generated service.",
        ),
      );
  }

  const compose = [
    "image",
    "entrypoint",
    "ports",
    ...(COMPOSE_BUILDERS.includes(type.id) ? ["command"] : []),
  ].filter(applies);
  const fields =
    compose.length === 0
      ? emptyPatch
      : lowerComposeFields(
          Object.fromEntries(
            compose.map((key) => {
              const value = service[key];
              return [key, key === "command" && type.id === "php" ? [value].flat().join(" ") : value];
            }),
          ),
          ctx,
          { basePath: [] },
        );
  const published = [...asList(fields.patch.ports), ...asList(overrides.patch.ports)];
  const webPort =
    CATALOG[type.id]?.movedFromPort80 === true ? ctx.serviceFacts[type.id]?.httpPort : undefined;
  const added =
    webPort === undefined ? published : published.map((entry: unknown) => withWebPort(entry, webPort));
  if (webPort !== undefined && !equal(added, published))
    diagnostics.push(
      rewrittenServiceKey({
        ctx,
        relative: applies("ports") ? ["ports"] : ["overrides", "ports"],
        message: `The web server listened on port 80 in Lando 3, and listens on ${webPort} in Lando 4. The host port is the same.`,
        remediation: `Use port ${webPort} in anything else that reaches this service on port 80.`,
      }),
    );
  return mergePatches(
    { patch: environment === undefined ? {} : { environment }, diagnostics },
    fields,
    overrides,
    applies("volumes") ? lowerVolumes(service, ctx, asList(overrides.patch.volumes)) : emptyPatch,
    {
      patch: added.length > 0 ? { ports: [...new Set([...asList(earlier.patch.ports), ...added])] } : {},
      diagnostics: [],
    },
  );
};
