import { homedir } from "node:os";
import { isAbsolute, posix, resolve as resolvePath, win32 } from "node:path";
import { PortablePath, type ServiceConfig } from "@lando/sdk/schema";
import type { ServiceFeatureContext } from "@lando/sdk/services";

const DRIVE_LETTER_PREFIX = /^[A-Za-z]:[\\/]/;

export const canonicalTarget = (target: string): string => posix.resolve("/", target);

export const appMountTarget = (appMount: ServiceConfig["appMount"]): PortablePath =>
  PortablePath.make(canonicalTarget(typeof appMount === "object" ? appMount.target : "/app"));

// The stock PHP and Node images inherit this PATH; Lando's image layers leave it alone.
const STOCK_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export const addProjectCommandPath = (ctx: ServiceFeatureContext, directories: readonly string[]): void => {
  const { appMount, environment } = ctx.normalizedConfig;
  if (appMount === false || environment?.PATH !== undefined) return;
  const target = appMountTarget(appMount);
  if (target.includes(":")) return;
  ctx.addEnv(
    "PATH",
    [...directories.map((directory) => posix.join(target, directory)), STOCK_PATH].join(":"),
  );
};

export const isAppRelativeSource = (source: string): boolean =>
  !source.startsWith("~") && !isAbsolute(source) && !win32.isAbsolute(source) && !/^[A-Za-z]:/u.test(source);

export const resolveBindSource = (source: string, appRoot: string): string => {
  if (DRIVE_LETTER_PREFIX.test(source)) return source;
  const expanded =
    source === "~" ? homedir() : source.startsWith("~/") ? homedir() + source.slice(1) : source;
  if (isAbsolute(expanded) || win32.isAbsolute(expanded)) return expanded;
  if (DRIVE_LETTER_PREFIX.test(appRoot) || appRoot.startsWith("\\\\"))
    return win32.resolve(appRoot, expanded);
  return resolvePath(appRoot, expanded);
};

export const addConfigFileMount = (
  ctx: ServiceFeatureContext,
  key: "server" | "php",
  target: Parameters<ServiceFeatureContext["addMount"]>[0]["target"],
): boolean => {
  const file = ctx.normalizedConfig.configFiles?.[key];
  if (file === undefined || file.length === 0) return false;
  ctx.addMount({
    type: "bind",
    source: resolveBindSource(file, ctx.appRoot),
    target,
    readOnly: true,
    ...(isAppRelativeSource(file) ? { relativeTo: "app" as const } : {}),
  });
  return true;
};
