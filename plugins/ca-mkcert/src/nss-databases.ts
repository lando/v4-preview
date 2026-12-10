/**
 * The NSS databases Linux browsers read their certificate trust from. Discovery only reads the
 * filesystem: it never creates a database. Chromium shares one database per user; Firefox keeps one
 * per profile under `~/.mozilla/firefox` and `${XDG_CONFIG_HOME:-~/.config}/mozilla/firefox`. Snap
 * and Flatpak sandboxes and the system-wide `/etc/pki/nssdb` are out of scope, as are legacy
 * `cert8.db` (DBM) databases, which current browsers no longer read.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, posix, sep } from "node:path";

import type { HostEnv } from "./homebrew-trust.ts";

const hostPath = { isAbsolute, join } as const;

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

/** `~/.config` unless `XDG_CONFIG_HOME` is an absolute directory; a relative value is ignored. */
const resolveXdgConfigHome = (
  home: string,
  env: HostEnv,
  pathApi: Pick<typeof posix, "isAbsolute" | "join">,
): string => {
  const configured = env.XDG_CONFIG_HOME;
  return configured !== undefined && pathApi.isAbsolute(configured)
    ? pathApi.join(configured, ".")
    : pathApi.join(home, ".config");
};

/**
 * Linux Firefox profile directories: `~/.mozilla/firefox`, then the XDG config tree Firefox 147+
 * uses when `~/.mozilla` is absent. Paths use posix separators, matching uninstall's other Linux
 * NSS candidates.
 */
export const linuxFirefoxProfileRoots = (home: string, env: HostEnv): readonly [string, string] => {
  const xdgConfig = resolveXdgConfigHome(home, env, posix);
  return [posix.join(home, ".mozilla", "firefox"), posix.join(xdgConfig, "mozilla", "firefox")];
};

type FirefoxRootKind = "mozilla" | "xdg";

interface FirefoxFound extends NssDatabase {
  readonly profileName: string;
  readonly rootKind: FirefoxRootKind;
  readonly xdgLabel: string;
}

const isFirefoxFound = (row: NssDatabase | FirefoxFound): row is FirefoxFound => "rootKind" in row;

const firefoxDatabasesFromRoot = async (
  root: string,
): Promise<ReadonlyArray<{ name: string; dir: string }>> => {
  const ini = await readFile(join(root, "profiles.ini"), "utf8").catch(() => undefined);
  if (ini === undefined) return [];
  const found: Array<{ name: string; dir: string }> = [];
  for (const { name, path, isRelative } of parseProfilesIni(ini)) {
    if (path === undefined || path.length === 0) continue;
    const rawDir = isRelative ? join(root, path) : path;
    if (!isAbsolute(rawDir)) continue;
    const dir = join(rawDir, ".");
    if (!(await isFile(join(dir, "cert9.db")))) continue;
    const profileName = name !== undefined && name.length > 0 ? name : basename(dir);
    found.push({ name: profileName, dir });
  }
  return found;
};

const firefoxDatabases = async (
  home: string,
  realHome: string,
  env: HostEnv,
): Promise<ReadonlyArray<FirefoxFound>> => {
  const defaultConfig = join(home, ".config");
  const xdgConfig = resolveXdgConfigHome(home, env, hostPath);
  const [realXdgConfig, realDefaultConfig] =
    xdgConfig === defaultConfig
      ? [undefined, undefined]
      : await Promise.all([
          realpath(xdgConfig).catch(() => undefined),
          realpath(defaultConfig).catch(() => join(realHome, ".config")),
        ]);
  const xdgLabel =
    xdgConfig === defaultConfig || (realXdgConfig !== undefined && realXdgConfig === realDefaultConfig)
      ? "~/.config"
      : xdgConfig;
  const roots = [
    { kind: "mozilla" as const, root: join(home, ".mozilla", "firefox") },
    { kind: "xdg" as const, root: join(xdgConfig, "mozilla", "firefox") },
  ];
  const databases: FirefoxFound[] = [];
  for (const { kind, root } of roots) {
    for (const { name, dir } of await firefoxDatabasesFromRoot(root)) {
      databases.push({
        name: `Firefox (${name})`,
        browser: "Firefox",
        dir,
        profileName: name,
        rootKind: kind,
        xdgLabel,
      });
    }
  }
  return databases;
};

const within = (path: string, dir: string, separator: string): boolean =>
  path === dir || path.startsWith(dir.endsWith(separator) ? dir : `${dir}${separator}`);

const inScopeWith = (
  path: string,
  home: string,
  joinPath: (...parts: string[]) => string,
  separator: string,
): boolean => {
  const normalizedPath = joinPath(path, ".");
  const normalizedHome = joinPath(home, ".");
  return (
    within(normalizedPath, normalizedHome, separator) &&
    !within(normalizedPath, joinPath(normalizedHome, "snap"), separator) &&
    !within(normalizedPath, joinPath(normalizedHome, ".var"), separator) &&
    !within(normalizedPath, "/etc", separator)
  );
};

/**
 * Whether a database's real directory is the user's own: inside the real home, outside the Snap
 * (`~/snap`) and Flatpak (`~/.var`) sandboxes, and not under `/etc`.
 */
export const isNssPathInScope = (real: string, realHome: string): boolean =>
  inScopeWith(real, realHome, join, sep);

/** POSIX-path form of {@link isNssPathInScope}, for Linux path planning on any host OS. */
export const isLinuxNssPathInScope = (path: string, home: string): boolean =>
  inScopeWith(path, home, posix.join, "/");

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
  const chromium = await chromiumDatabase(home, env);
  const found: ReadonlyArray<NssDatabase | FirefoxFound> = [
    ...(chromium === undefined ? [] : [chromium]),
    ...(await firefoxDatabases(home, realHome, env)),
  ];
  const seen = new Set<string>();
  const unique: Array<NssDatabase | FirefoxFound> = [];
  for (const database of found) {
    const real = await realpath(database.dir).catch(() => undefined);
    if (real === undefined || !isNssPathInScope(real, realHome) || seen.has(real)) continue;
    seen.add(real);
    unique.push(database);
  }
  const mozillaNames = new Set(
    unique.flatMap((row) => (isFirefoxFound(row) && row.rootKind === "mozilla" ? [row.profileName] : [])),
  );
  return unique.map((row) => {
    if (!isFirefoxFound(row)) return row;
    const { profileName, rootKind, xdgLabel, ...database } = row;
    return rootKind === "xdg" && mozillaNames.has(profileName)
      ? { ...database, name: `Firefox (${profileName}, ${xdgLabel})` }
      : database;
  });
};
