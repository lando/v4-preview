/**
 * The NSS databases Linux browsers read their certificate trust from. Discovery only reads the
 * filesystem: it never creates a database. Chromium shares one database per user; Firefox keeps one
 * per profile under `~/.mozilla/firefox` and `${XDG_CONFIG_HOME:-~/.config}/mozilla/firefox`. Snap
 * and Flatpak sandboxes and the system-wide `/etc/pki/nssdb` are out of scope, as are legacy
 * `cert8.db` (DBM) databases, which current browsers no longer read.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import path, { basename, isAbsolute, join, posix } from "node:path";

import type { HostEnv } from "./homebrew-trust.ts";

export interface NssDatabase {
  /** Row name, e.g. `Chrome and Chromium` or `Firefox (default-release)`. */
  readonly name: string;
  /** The browser to close or restart, in prose. */
  readonly browser: string;
  /** The database directory; certutil addresses it as `sql:<dir>`. */
  readonly dir: string;
}

const isDirectory = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

const isFile = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );

/**
 * Chromium (M146 and later) uses `~/.pki/nssdb` when that directory exists and the XDG data
 * directory otherwise; only the one it uses counts.
 */
const chromiumDatabase = async (home: string, env: HostEnv): Promise<NssDatabase | undefined> => {
  const xdgData =
    env.XDG_DATA_HOME !== undefined && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : undefined;
  for (const dir of [
    join(home, ".pki", "nssdb"),
    join(xdgData ?? join(home, ".local", "share"), "pki", "nssdb"),
  ]) {
    if (await isDirectory(dir)) return { name: "Chrome and Chromium", browser: "Chrome or Chromium", dir };
  }
  return undefined;
};

interface ProfileEntry {
  readonly name?: string;
  readonly path?: string;
  readonly isRelative: boolean;
}

/** The `[Profile*]` sections of a Firefox `profiles.ini`. */
export const parseProfilesIni = (text: string): ReadonlyArray<ProfileEntry> => {
  const profiles: Array<{ name?: string; path?: string; isRelative: boolean }> = [];
  let current: { name?: string; path?: string; isRelative: boolean } | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    const section = /^\[(.+)\]$/u.exec(line);
    if (section !== null) {
      current = section[1]?.startsWith("Profile") === true ? { isRelative: false } : undefined;
      if (current !== undefined) profiles.push(current);
      continue;
    }
    if (current === undefined) continue;
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "Name") current.name = value;
    else if (key === "Path") current.path = value;
    else if (key === "IsRelative") current.isRelative = value === "1";
  }
  return profiles;
};

type PathApi = Pick<typeof posix, "isAbsolute" | "join" | "sep">;

const resolveXdgConfigHome = (home: string, env: HostEnv, pathApi: PathApi = path): string => {
  const configured = env.XDG_CONFIG_HOME;
  return configured !== undefined && pathApi.isAbsolute(configured)
    ? pathApi.join(configured, ".")
    : pathApi.join(home, ".config");
};

const within = (candidate: string, dir: string, separator: string): boolean =>
  candidate === dir || candidate.startsWith(dir.endsWith(separator) ? dir : `${dir}${separator}`);

/**
 * Whether a database's directory stays inside the user's home, outside the Snap (`~/snap`) and
 * Flatpak (`~/.var`) sandboxes, and not under `/etc`.
 */
const inScope = (candidate: string, home: string, pathApi: PathApi = path): boolean => {
  const normalizedPath = pathApi.join(candidate, ".");
  const normalizedHome = pathApi.join(home, ".");
  return (
    within(normalizedPath, normalizedHome, pathApi.sep) &&
    !within(normalizedPath, pathApi.join(normalizedHome, "snap"), pathApi.sep) &&
    !within(normalizedPath, pathApi.join(normalizedHome, ".var"), pathApi.sep) &&
    !within(normalizedPath, "/etc", pathApi.sep)
  );
};

/**
 * Linux Firefox's XDG profile directory (`${XDG_CONFIG_HOME:-~/.config}/mozilla/firefox`) when it
 * stays within Lando's NSS scope lexically and after symlink resolution; `undefined` otherwise.
 * Paths use posix separators, matching uninstall's other Linux NSS candidates.
 */
export const linuxXdgFirefoxRoot = async (home: string, env: HostEnv): Promise<string | undefined> => {
  const root = posix.join(resolveXdgConfigHome(home, env, posix), "mozilla", "firefox");
  const [realHome, realRoot] = await Promise.all([
    realpath(home).catch(() => undefined),
    realpath(root).catch(() => undefined),
  ]);
  if (realHome !== undefined && realRoot !== undefined) {
    return inScope(realRoot, realHome) ? root : undefined;
  }
  return inScope(root, home, posix) ? root : undefined;
};

const firefoxDatabasesFromRoot = async (
  root: string,
): Promise<ReadonlyArray<{ name: string; dir: string }>> => {
  const ini = await readFile(join(root, "profiles.ini"), "utf8").catch(() => undefined);
  if (ini === undefined) return [];
  const found: Array<{ name: string; dir: string }> = [];
  for (const { name, path: profilePath, isRelative } of parseProfilesIni(ini)) {
    if (profilePath === undefined || profilePath.length === 0) continue;
    const rawDir = isRelative ? join(root, profilePath) : profilePath;
    if (!isAbsolute(rawDir)) continue;
    const dir = join(rawDir, ".");
    if (!(await isFile(join(dir, "cert9.db")))) continue;
    const profileName = name !== undefined && name.length > 0 ? name : basename(dir);
    found.push({ name: profileName, dir });
  }
  return found;
};

const firefoxXdgLabel = async (home: string, xdgConfig: string): Promise<string> => {
  const defaultConfig = join(home, ".config");
  if (xdgConfig === defaultConfig) return "~/.config";
  const [realXdg, realDefault] = await Promise.all([
    realpath(xdgConfig).catch(() => undefined),
    realpath(defaultConfig).catch(() => undefined),
  ]);
  return realXdg !== undefined && realXdg === realDefault ? "~/.config" : xdgConfig;
};

/**
 * Every in-scope browser database for the user whose home is `env.HOME`, each real directory once.
 * None off Linux.
 */
export const discoverNssDatabases = async (
  env: HostEnv,
  platform: string,
): Promise<ReadonlyArray<NssDatabase>> => {
  const home = env.HOME;
  if (platform !== "linux" || home === undefined || !isAbsolute(home)) return [];
  const realHome = await realpath(home).catch(() => undefined);
  if (realHome === undefined) return [];

  const seen = new Set<string>();
  const accept = async (dir: string): Promise<boolean> => {
    const real = await realpath(dir).catch(() => undefined);
    if (real === undefined || !inScope(real, realHome) || seen.has(real)) return false;
    seen.add(real);
    return true;
  };

  const databases: NssDatabase[] = [];
  const chromium = await chromiumDatabase(home, env);
  if (chromium !== undefined && (await accept(chromium.dir))) databases.push(chromium);

  const mozillaNames = new Set<string>();
  for (const { name, dir } of await firefoxDatabasesFromRoot(join(home, ".mozilla", "firefox"))) {
    if (!(await accept(dir))) continue;
    mozillaNames.add(name);
    databases.push({ name: `Firefox (${name})`, browser: "Firefox", dir });
  }

  const xdgConfig = resolveXdgConfigHome(home, env);
  let xdgLabel: string | undefined;
  for (const { name, dir } of await firefoxDatabasesFromRoot(join(xdgConfig, "mozilla", "firefox"))) {
    if (!(await accept(dir))) continue;
    let rowName = `Firefox (${name})`;
    if (mozillaNames.has(name)) {
      if (xdgLabel === undefined) xdgLabel = await firefoxXdgLabel(home, xdgConfig);
      rowName = `Firefox (${name}, ${xdgLabel})`;
    }
    databases.push({ name: rowName, browser: "Firefox", dir });
  }
  return databases;
};
