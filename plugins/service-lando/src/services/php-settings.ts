import { posix } from "node:path";
import { type MountPlan, PortablePath, type ServiceConfig, mountTargetCovers } from "@lando/sdk/schema";
import type { ServiceFeatureContext, ServiceMountIntent } from "@lando/sdk/services";
import { type SettingsIssue, phpIniDialect, renderSettings } from "@lando/sdk/settings";
import { ServiceConfigIssue, ServiceConfigIssues, type ServiceConfigWarning } from "./_feature-helpers.ts";
import { addConfigFileMount } from "./_volume-helpers.ts";
import { PHP_DEVELOPMENT_DEFAULTS } from "./php-baseline.ts";
import type { PhpRuntimePolicy } from "./php-runtime-policy.ts";
import type { PhpXdebug } from "./php-xdebug.ts";

/**
 * Sorts after every ini file in the official images' scan directory, including
 * Lando's `10-lando-baseline.ini` and `zz-lando-*.ini` drop-ins, so authored
 * `ini:` settings win over every other file.
 */
export const PHP_SETTINGS_INI_PATH = "/usr/local/etc/php/conf.d/zzz-landofile.ini";

const PHP_SETTINGS_HEADER =
  "Lando writes this file from the ini: settings of this service in the Landofile.\nChange them there, then run lando restart.";

/** Directives `xdebug:` owns: the mode toggle, and the client address XDEBUG_CONFIG overrides. */
const XDEBUG_MANAGED_KEYS: ReadonlySet<string> = new Set([
  "xdebug.mode",
  "xdebug.client_host",
  "xdebug.client_port",
]);

/**
 * The author's `configFiles.php`. It sorts after the image's own ini files and
 * Lando's baseline, and before the `zz-lando-*.ini` drop-ins and `ini:`, so
 * Lando's Xdebug and mail settings and `ini:` win over it.
 */
export const PHP_CONFIG_FILE_PATH = PortablePath.make("/usr/local/etc/php/conf.d/zz-config-files.ini");

type PhpIni = NonNullable<ServiceConfig["ini"]>;

const authoredIni = (ini: ServiceConfig["ini"]): PhpIni | undefined =>
  ini === undefined || Object.keys(ini).length === 0 ? undefined : ini;

type IssueList = readonly [ServiceConfigIssue, ...ServiceConfigIssue[]];

const throwAll = (issues: ReadonlyArray<ServiceConfigIssue>): void => {
  const [first, ...rest] = issues;
  if (first !== undefined) throw new ServiceConfigIssues([first, ...rest]);
};

const settingsIssue = ({ path, message, suggestion, reason }: SettingsIssue): ServiceConfigIssue =>
  new ServiceConfigIssue(["ini", ...path], message, {
    reason,
    ...(suggestion === undefined ? {} : { suggestion }),
  });

const renderedIni = (
  ini: PhpIni,
):
  | { readonly _tag: "Rendered"; readonly text: string }
  | { readonly _tag: "Invalid"; readonly issues: IssueList } => {
  const rendered = renderSettings(phpIniDialect, { header: PHP_SETTINGS_HEADER, entries: ini });
  switch (rendered._tag) {
    case "Rendered":
      return rendered;
    case "Invalid": {
      const [first, ...rest] = rendered.issues;
      return { _tag: "Invalid", issues: [settingsIssue(first), ...rest.map(settingsIssue)] };
    }
    default:
      return rendered satisfies never;
  }
};

const unprovenRuntimeIssue = (
  policy: PhpRuntimePolicy,
  path: readonly ["ini"] | readonly ["configFiles", "php"],
): ServiceConfigIssue | undefined => {
  const family = policy.baseFamily;
  const subject = path[0] === "ini" ? "ini: settings" : "the configFiles.php file";
  switch (family.kind) {
    case "known":
      return undefined;
    case "unknown":
      return new ServiceConfigIssue(
        path,
        family.reason === "replacement-build"
          ? `This PHP service builds its own image, so Lando cannot tell which directory its PHP reads ini files from and cannot apply ${subject}.`
          : `This PHP service runs an image Lando cannot prove is an official php:<version>-<variant>-<debian-suite> image, so Lando cannot tell which directory its PHP reads ini files from and cannot apply ${subject}.`,
        {
          reason: "settings.unproven-runtime",
          suggestion:
            "Mount your own .ini file into your image's PHP ini scan directory with mounts:, or remove image: or the build context to use Lando's PHP image.",
        },
      );
    default:
      return family satisfies never;
  }
};

const managedXdebugIssues = (ini: PhpIni, xdebug: PhpXdebug): ReadonlyArray<ServiceConfigIssue> =>
  xdebug === false
    ? []
    : Object.keys(ini)
        .filter((key) => XDEBUG_MANAGED_KEYS.has(key))
        .sort()
        .map(
          (key) =>
            new ServiceConfigIssue(
              ["ini", key],
              `ini sets ${key}, which Lando manages while xdebug: is enabled.`,
              {
                reason: "settings.managed-key",
                suggestion:
                  "Choose the mode with xdebug: (for example xdebug: debug,develop) and switch it with lando xdebug on or off; Lando points Xdebug at your IDE itself. To own these settings, set xdebug: false and install Xdebug in your own image.",
              },
            ),
        );

/** Refuse `ini` settings Lando cannot deliver literally, or that conflict with what it manages. */
export const validatePhpIni = (input: {
  readonly ini: ServiceConfig["ini"];
  readonly policy: PhpRuntimePolicy;
  readonly xdebug: PhpXdebug;
}): void => {
  const ini = authoredIni(input.ini);
  if (ini === undefined) return;
  const runtime = unprovenRuntimeIssue(input.policy, ["ini"]);
  if (runtime !== undefined) throw runtime;
  const rendered = renderedIni(ini);
  throwAll([
    ...(rendered._tag === "Invalid" ? rendered.issues : []),
    ...managedXdebugIssues(ini, input.xdebug),
  ]);
};

/** Refuse a `configFiles.php` on an image whose PHP ini directory Lando does not know. */
export const validatePhpConfigFile = (
  configFiles: ServiceConfig["configFiles"],
  policy: PhpRuntimePolicy,
): void => {
  if (configFiles?.php === undefined) return;
  const runtime = unprovenRuntimeIssue(policy, ["configFiles", "php"]);
  if (runtime !== undefined) throw runtime;
};

type PhpSizeKey = "memory_limit" | "post_max_size" | "upload_max_filesize";

/** PHP's compiled-in values, which an official image without Lando's baseline keeps. */
const PHP_BUILT_IN_SIZES = { memory_limit: "128M", post_max_size: "8M", upload_max_filesize: "2M" } as const;

/** PHP's K/M/G shorthand as bytes, or `undefined` for text PHP does not read as a plain size. */
const phpSizeBytes = (value: string): number | undefined => {
  const [, amount, unit = ""] = /^\s*(-?(?:0|[1-9][0-9]*))\s*([kmg]?)\s*$/iu.exec(value) ?? [];
  return amount === undefined
    ? undefined
    : Number(amount) * 1024 ** ["", "k", "m", "g"].indexOf(unit.toLowerCase());
};

/**
 * Advice for size limits that work against each other once `ini` is laid over the
 * image's own values. Each finding points at a limit the author set.
 */
export const phpIniWarnings = (
  ini: ServiceConfig["ini"],
  policy: PhpRuntimePolicy,
): ReadonlyArray<ServiceConfigWarning> => {
  const limit = (key: PhpSizeKey) => {
    const authored = ini?.[key];
    const inherited =
      policy.artifactSource === "stock"
        ? PHP_DEVELOPMENT_DEFAULTS.find(({ setting }) => setting === key)?.value
        : PHP_BUILT_IN_SIZES[key];
    const text = String(authored ?? inherited);
    return {
      key,
      text,
      bytes: phpSizeBytes(text),
      authored: authored !== undefined,
      label: authored === undefined ? `${text} by default` : text,
    };
  };
  const memory = limit("memory_limit");
  const post = limit("post_max_size");
  const upload = limit("upload_max_filesize");
  // PHP reads a post_max_size of 0 or less, and a negative memory_limit, as unlimited.
  if (post.bytes === undefined || post.bytes <= 0) return [];
  const warning = (
    low: typeof post,
    high: typeof post,
    reason: string,
    consequence: string,
  ): ReadonlyArray<ServiceConfigWarning> =>
    low.bytes === undefined ||
    high.bytes === undefined ||
    low.bytes < 0 ||
    low.bytes >= high.bytes ||
    !(low.authored || high.authored)
      ? []
      : [
          {
            reason,
            path: ["ini", low.authored ? low.key : high.key],
            message: `${low.key} is ${low.label}, below ${high.key} at ${high.label}. ${consequence}`,
            suggestion: `Set ${low.key} above ${high.text} under ini:, or lower ${high.key}.`,
          },
        ];
  return [
    ...warning(
      post,
      upload,
      "settings.upload-exceeds-post",
      "PHP discards every file and form field of a request larger than post_max_size, so the largest upload it allows arrives empty.",
    ),
    ...warning(
      memory,
      post,
      "settings.post-exceeds-memory",
      "A script that reads the largest request PHP accepts can run out of memory.",
    ),
  ];
};

/** Refuse an authored mount that would replace a file Lando mounts, or the directory holding it. */
const assertMountTargetFree = (
  file: string,
  authoredMounts: ReadonlyArray<MountPlan>,
  slot: { readonly path: ReadonlyArray<string>; readonly holds: string; readonly alternative: string },
): void =>
  throwAll(
    authoredMounts
      .filter((mount) => mountTargetCovers(mount.target, file))
      .map(
        (mount) =>
          new ServiceConfigIssue(
            slot.path,
            `An authored mount at ${mount.target} would replace ${file}, where Lando ${slot.holds}.`,
            {
              reason: "settings.reserved-mount",
              suggestion: `Mount individual files into ${posix.dirname(file)} instead of the directory, or ${slot.alternative}.`,
            },
          ),
      ),
  );

/** Mount the author's `configFiles.php`, when set. */
export const addPhpConfigFileMount = (ctx: ServiceFeatureContext): void => {
  if (ctx.normalizedConfig.configFiles?.php === undefined) return;
  assertMountTargetFree(PHP_CONFIG_FILE_PATH, ctx.authoredMounts, {
    path: ["configFiles", "php"],
    holds: "mounts this service's configFiles.php",
    alternative: "remove configFiles.php and keep your own mount",
  });
  addConfigFileMount(ctx, "php", PHP_CONFIG_FILE_PATH);
};

/**
 * The drop-in mount for authored `ini`, or `undefined` when none is set. Throws
 * when an authored mount would replace the file or the directory holding it.
 */
export const phpIniMount = (
  ini: ServiceConfig["ini"],
  authoredMounts: ReadonlyArray<MountPlan>,
): ServiceMountIntent | undefined => {
  const settings = authoredIni(ini);
  if (settings === undefined) return undefined;
  assertMountTargetFree(PHP_SETTINGS_INI_PATH, authoredMounts, {
    path: ["ini"],
    holds: "writes this service's ini: settings",
    alternative: "move these settings into your own mounted file and remove ini:",
  });
  const rendered = renderedIni(settings);
  if (rendered._tag === "Invalid") throw new ServiceConfigIssues(rendered.issues);
  return {
    type: "inline",
    target: PortablePath.make(PHP_SETTINGS_INI_PATH),
    content: rendered.text,
    mode: 0o444,
    readOnly: true,
  };
};
