import { posix } from "node:path";
import { type MountPlan, PortablePath, type ServiceConfig } from "@lando/sdk/schema";
import type { ServiceMountIntent } from "@lando/sdk/services";
import { type SettingsIssue, phpIniDialect, renderSettings } from "@lando/sdk/settings";
import { ServiceConfigIssue, ServiceConfigIssues } from "./_feature-helpers.ts";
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

const unprovenRuntimeIssue = (policy: PhpRuntimePolicy): ServiceConfigIssue | undefined => {
  const family = policy.baseFamily;
  switch (family.kind) {
    case "known":
      return undefined;
    case "unknown":
      return new ServiceConfigIssue(
        ["ini"],
        family.reason === "replacement-build"
          ? "This PHP service builds its own image, so Lando cannot tell which directory its PHP reads ini files from and cannot apply ini: settings."
          : "This PHP service runs an image Lando cannot prove is an official php:<version>-<variant>-<debian-suite> image, so Lando cannot tell which directory its PHP reads ini files from and cannot apply ini: settings.",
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
  const runtime = unprovenRuntimeIssue(input.policy);
  if (runtime !== undefined) throw runtime;
  const rendered = renderedIni(ini);
  throwAll([
    ...(rendered._tag === "Invalid" ? rendered.issues : []),
    ...managedXdebugIssues(ini, input.xdebug),
  ]);
};

const hidesSettingsFile = (target: string): boolean => {
  const normalized = posix.normalize(target).replace(/(?<=.)\/+$/u, "");
  return (
    normalized === PHP_SETTINGS_INI_PATH ||
    PHP_SETTINGS_INI_PATH.startsWith(normalized === "/" ? "/" : `${normalized}/`)
  );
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
  throwAll(
    authoredMounts
      .filter((mount) => hidesSettingsFile(mount.target))
      .map(
        (mount) =>
          new ServiceConfigIssue(
            ["ini"],
            `An authored mount at ${mount.target} would replace ${PHP_SETTINGS_INI_PATH}, where Lando writes this service's ini: settings.`,
            {
              reason: "settings.reserved-mount",
              suggestion: `Mount individual files into ${posix.dirname(PHP_SETTINGS_INI_PATH)} instead of the directory, or move these settings into your own mounted file and remove ini:.`,
            },
          ),
      ),
  );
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
