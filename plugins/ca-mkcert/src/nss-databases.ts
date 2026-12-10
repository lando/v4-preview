/**
 * The NSS databases Linux browsers read their certificate trust from. Discovery only reads the
 * filesystem: it never creates a database. Chromium shares one database per user (or per Snap /
 * Flatpak sandbox); Firefox keeps one per profile under `~/.mozilla/firefox`,
 * `${XDG_CONFIG_HOME:-~/.config}/mozilla/firefox`, and its Snap and Flatpak sandboxes (including
 * profiles registered in `Profile Groups/<storeID>.sqlite`). Each database must contain `cert9.db`
 * and stay inside its own home or sandbox boundary; the system-wide `/etc/pki/nssdb` and legacy
 * `cert8.db` (DBM) databases are out of scope.
 */
import { Database } from "bun:sqlite";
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

export interface LinuxUninstallNssTargets {
  /** Single-directory NSS databases (Chromium/Chrome native, Snap, Flatpak, plus legacy `/etc/pki/nssdb`). */
  readonly databases: ReadonlyArray<string>;
  /** Firefox profile root directories whose immediate subdirectories may hold `cert9.db`. */
  readonly firefoxRoots: ReadonlyArray<string>;
}

type PathApi = Pick<typeof posix, "isAbsolute" | "join" | "sep">;

const SAFE_STORE_ID = /^[A-Za-z0-9._-]+$/u;

const isFile = (filePath: string): Promise<boolean> =>
  stat(filePath).then(
    (info) => info.isFile(),
    () => false,
  );

const resolveXdgDir = (configured: string | undefined, fallback: string, pathApi: PathApi = path): string =>
  configured !== undefined && pathApi.isAbsolute(configured) ? pathApi.join(configured, ".") : fallback;

const within = (candidate: string, dir: string, separator: string): boolean =>
  candidate === dir || candidate.startsWith(dir.endsWith(separator) ? dir : `${dir}${separator}`);

/** Native browser storage: inside `home`, outside Snap (`~/snap`), Flatpak (`~/.var`), and `/etc`. */
const inNativeScope = (candidate: string, home: string, pathApi: PathApi = path): boolean => {
  const normalizedPath = pathApi.join(candidate, ".");
  const normalizedHome = pathApi.join(home, ".");
  return (
    within(normalizedPath, normalizedHome, pathApi.sep) &&
    !within(normalizedPath, pathApi.join(normalizedHome, "snap"), pathApi.sep) &&
    !within(normalizedPath, pathApi.join(normalizedHome, ".var"), pathApi.sep) &&
    !within(normalizedPath, "/etc", pathApi.sep)
  );
};

/** Sandboxed browser storage: inside both `sandboxDir` and `home`, and never under `/etc`. */
const inSandboxScope = (
  candidate: string,
  sandboxDir: string,
  home: string,
  pathApi: PathApi = path,
): boolean => {
  const normalizedPath = pathApi.join(candidate, ".");
  const normalizedSandbox = pathApi.join(sandboxDir, ".");
  const normalizedHome = pathApi.join(home, ".");
  return (
    within(normalizedPath, normalizedSandbox, pathApi.sep) &&
    within(normalizedPath, normalizedHome, pathApi.sep) &&
    !within(normalizedPath, "/etc", pathApi.sep)
  );
};

interface ProfileEntry {
  readonly name?: string;
  readonly path?: string;
  readonly isRelative?: boolean;
  readonly storeId?: string;
}

/** The `[Profile*]` sections of a Firefox `profiles.ini`. */
export const parseProfilesIni = (text: string): ReadonlyArray<ProfileEntry> => {
  const profiles: Array<{ name?: string; path?: string; isRelative?: boolean; storeId?: string }> = [];
  let current: { name?: string; path?: string; isRelative?: boolean; storeId?: string } | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    const section = /^\[(.+)\]$/u.exec(line);
    if (section !== null) {
      current = section[1]?.startsWith("Profile") === true ? {} : undefined;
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
    else if (key === "StoreID") current.storeId = value;
  }
  return profiles;
};

const firstCert9Dir = async (candidates: ReadonlyArray<string>): Promise<string | undefined> => {
  for (const dir of candidates) {
    if (await isFile(join(dir, "cert9.db"))) return dir;
  }
  return undefined;
};

/**
 * Profiles registered in Firefox 138+ selectable-profile datastores (`Profile Groups/<storeID>.sqlite`).
 * `profiles.ini` only tracks the most recently used profile in a group; the rest live in SQLite.
 */
const profileGroupEntries = async (
  root: string,
  storeIds: ReadonlySet<string>,
  allowed: (real: string) => boolean,
): Promise<ReadonlyArray<{ name: string; dir: string }>> => {
  const found: Array<{ name: string; dir: string }> = [];
  for (const storeId of storeIds) {
    if (storeId === "." || storeId === ".." || !SAFE_STORE_ID.test(storeId)) continue;
    const dbPath = join(root, "Profile Groups", `${storeId}.sqlite`);
    const realDb = await realpath(dbPath).catch(() => undefined);
    if (realDb === undefined || !allowed(realDb) || !(await isFile(realDb))) continue;
    let rows: ReadonlyArray<{ path?: unknown; name?: unknown }>;
    try {
      const db = new Database(realDb, { readonly: true });
      try {
        rows = db.query('SELECT "path", "name" FROM "Profiles"').all() as ReadonlyArray<{
          path?: unknown;
          name?: unknown;
        }>;
      } finally {
        db.close();
      }
    } catch {
      continue;
    }
    for (const row of rows) {
      if (typeof row.path !== "string" || row.path.length === 0) continue;
      const rawDir = isAbsolute(row.path) ? row.path : join(root, row.path);
      if (!isAbsolute(rawDir)) continue;
      const dir = join(rawDir, ".");
      if (!(await isFile(join(dir, "cert9.db")))) continue;
      const trimmedName = typeof row.name === "string" ? row.name.trim() : "";
      found.push({ name: trimmedName.length > 0 ? trimmedName : basename(dir), dir });
    }
  }
  return found;
};

const firefoxDatabasesFromRoot = async (
  root: string,
  allowed: (real: string) => boolean,
): Promise<ReadonlyArray<{ name: string; dir: string }>> => {
  const ini = await readFile(join(root, "profiles.ini"), "utf8").catch(() => undefined);
  if (ini === undefined) return [];
  const found: Array<{ name: string; dir: string }> = [];
  const storeIds = new Set<string>();
  for (const entry of parseProfilesIni(ini)) {
    if (entry.storeId !== undefined && entry.storeId.length > 0) storeIds.add(entry.storeId);
    const profilePath = entry.path;
    if (profilePath === undefined || profilePath.length === 0) continue;
    const isRelative = entry.isRelative ?? !isAbsolute(profilePath);
    const rawDir = isRelative ? join(root, profilePath) : profilePath;
    if (!isAbsolute(rawDir)) continue;
    const dir = join(rawDir, ".");
    if (!(await isFile(join(dir, "cert9.db")))) continue;
    const profileName = entry.name !== undefined && entry.name.length > 0 ? entry.name : basename(dir);
    found.push({ name: profileName, dir });
  }
  if (storeIds.size > 0) {
    found.push(...(await profileGroupEntries(root, storeIds, allowed)));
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

const collectFirefoxPair = async (input: {
  readonly legacyRoot: string;
  readonly xdgRoot: string;
  readonly allowed: (real: string) => boolean;
  readonly baseLabel: (name: string) => string;
  readonly xdgCollisionLabel: (name: string) => Promise<string>;
  readonly accept: (dir: string, allowed: (real: string) => boolean) => Promise<boolean>;
  readonly out: NssDatabase[];
}): Promise<void> => {
  const legacyNames = new Set<string>();
  for (const { name, dir } of await firefoxDatabasesFromRoot(input.legacyRoot, input.allowed)) {
    if (!(await input.accept(dir, input.allowed))) continue;
    legacyNames.add(name);
    input.out.push({ name: input.baseLabel(name), browser: "Firefox", dir });
  }
  for (const { name, dir } of await firefoxDatabasesFromRoot(input.xdgRoot, input.allowed)) {
    if (!(await input.accept(dir, input.allowed))) continue;
    const rowName = legacyNames.has(name) ? await input.xdgCollisionLabel(name) : input.baseLabel(name);
    input.out.push({ name: rowName, browser: "Firefox", dir });
  }
};

/**
 * Resolve a sandboxed browser base directory under `realHome`. Returns `undefined` when absent or
 * symlinked outside `realHome` / into `/etc`.
 */
const resolveSandbox = async (
  sandboxDir: string,
  realHome: string,
): Promise<((real: string) => boolean) | undefined> => {
  const realSandbox = await realpath(sandboxDir).catch(() => undefined);
  if (realSandbox === undefined || !inSandboxScope(realSandbox, realSandbox, realHome)) return undefined;
  return (real: string) => inSandboxScope(real, realSandbox, realHome);
};

const scopedNativePosix = async (
  candidate: string,
  home: string,
  realHome: string | undefined,
): Promise<string | undefined> => {
  if (realHome !== undefined) {
    const realCandidate = await realpath(candidate).catch(() => undefined);
    if (realCandidate !== undefined) {
      return inNativeScope(realCandidate, realHome) ? candidate : undefined;
    }
  }
  return inNativeScope(candidate, home, posix) ? candidate : undefined;
};

const scopedSandboxPosix = async (
  candidate: string,
  sandboxDir: string,
  realHome: string | undefined,
): Promise<string | undefined> => {
  if (realHome !== undefined) {
    const [realSandbox, realCandidate] = await Promise.all([
      realpath(sandboxDir).catch(() => undefined),
      realpath(candidate).catch(() => undefined),
    ]);
    if (realSandbox !== undefined && realCandidate !== undefined) {
      return inSandboxScope(realCandidate, realSandbox, realHome) ? candidate : undefined;
    }
  }
  return candidate;
};

/**
 * Every Linux NSS database and Firefox profile root that uninstall should inspect for manual
 * cleanup. Covers native, XDG, Snap, and Flatpak browsers plus legacy `/etc/pki/nssdb`. Paths use
 * posix separators, matching uninstall's other Linux candidates.
 */
export const linuxUninstallNssTargets = async (
  home: string,
  env: HostEnv,
): Promise<LinuxUninstallNssTargets> => {
  const realHome = await realpath(home).catch(() => undefined);
  const xdgData = resolveXdgDir(env.XDG_DATA_HOME, posix.join(home, ".local", "share"), posix);
  const xdgConfig = resolveXdgDir(env.XDG_CONFIG_HOME, posix.join(home, ".config"), posix);

  const snapChromium = posix.join(home, "snap", "chromium");
  const flatpakChromium = posix.join(home, ".var", "app", "org.chromium.Chromium");
  const flatpakChrome = posix.join(home, ".var", "app", "com.google.Chrome");
  const snapFirefox = posix.join(home, "snap", "firefox", "common");
  const flatpakFirefox = posix.join(home, ".var", "app", "org.mozilla.firefox");

  const [
    xdgChromium,
    snapChromiumLegacy,
    snapChromiumXdg,
    flatpakChromiumLegacy,
    flatpakChromiumXdg,
    flatpakChromeLegacy,
    flatpakChromeXdg,
    xdgFirefox,
    snapFirefoxLegacy,
    snapFirefoxXdg,
    flatpakFirefoxLegacy,
    flatpakFirefoxXdg,
  ] = await Promise.all([
    scopedNativePosix(posix.join(xdgData, "pki", "nssdb"), home, realHome),
    scopedSandboxPosix(posix.join(snapChromium, "current", ".pki", "nssdb"), snapChromium, realHome),
    scopedSandboxPosix(
      posix.join(snapChromium, "current", ".local", "share", "pki", "nssdb"),
      snapChromium,
      realHome,
    ),
    scopedSandboxPosix(posix.join(flatpakChromium, ".pki", "nssdb"), flatpakChromium, realHome),
    scopedSandboxPosix(posix.join(flatpakChromium, "data", "pki", "nssdb"), flatpakChromium, realHome),
    scopedSandboxPosix(posix.join(flatpakChrome, ".pki", "nssdb"), flatpakChrome, realHome),
    scopedSandboxPosix(posix.join(flatpakChrome, "data", "pki", "nssdb"), flatpakChrome, realHome),
    scopedNativePosix(posix.join(xdgConfig, "mozilla", "firefox"), home, realHome),
    scopedSandboxPosix(posix.join(snapFirefox, ".mozilla", "firefox"), snapFirefox, realHome),
    scopedSandboxPosix(posix.join(snapFirefox, ".config", "mozilla", "firefox"), snapFirefox, realHome),
    scopedSandboxPosix(posix.join(flatpakFirefox, ".mozilla", "firefox"), flatpakFirefox, realHome),
    scopedSandboxPosix(posix.join(flatpakFirefox, "config", "mozilla", "firefox"), flatpakFirefox, realHome),
  ]);

  const defined = (items: ReadonlyArray<string | undefined>): ReadonlyArray<string> =>
    items.filter((item): item is string => item !== undefined);

  return {
    databases: defined([
      posix.join(home, ".pki", "nssdb"),
      xdgChromium,
      snapChromiumLegacy,
      snapChromiumXdg,
      flatpakChromiumLegacy,
      flatpakChromiumXdg,
      flatpakChromeLegacy,
      flatpakChromeXdg,
      "/etc/pki/nssdb",
    ]),
    firefoxRoots: defined([
      posix.join(home, ".mozilla", "firefox"),
      xdgFirefox,
      snapFirefoxLegacy,
      snapFirefoxXdg,
      flatpakFirefoxLegacy,
      flatpakFirefoxXdg,
    ]),
  };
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
  const accept = async (dir: string, allowed: (real: string) => boolean): Promise<boolean> => {
    const real = await realpath(dir).catch(() => undefined);
    if (real === undefined || !allowed(real) || seen.has(real)) return false;
    seen.add(real);
    return true;
  };
  const nativeAllowed = (real: string) => inNativeScope(real, realHome);

  const databases: NssDatabase[] = [];

  // Native Chrome / Chromium (M146+ uses ~/.pki/nssdb when initialized, else $XDG_DATA_HOME/pki/nssdb).
  const xdgData = resolveXdgDir(env.XDG_DATA_HOME, join(home, ".local", "share"));
  const nativeChromium = await firstCert9Dir([join(home, ".pki", "nssdb"), join(xdgData, "pki", "nssdb")]);
  if (nativeChromium !== undefined && (await accept(nativeChromium, nativeAllowed))) {
    databases.push({ name: "Chrome and Chromium", browser: "Chrome or Chromium", dir: nativeChromium });
  }

  // Sandboxed Chromium-family browsers (Snap Chromium, Flatpak Chromium, Flatpak Chrome).
  const sandboxedChromium = [
    {
      sandbox: join(home, "snap", "chromium"),
      candidates: [
        join(home, "snap", "chromium", "current", ".pki", "nssdb"),
        join(home, "snap", "chromium", "current", ".local", "share", "pki", "nssdb"),
      ],
      name: "Chromium (Snap)",
      browser: "Chromium",
    },
    {
      sandbox: join(home, ".var", "app", "org.chromium.Chromium"),
      candidates: [
        join(home, ".var", "app", "org.chromium.Chromium", ".pki", "nssdb"),
        join(home, ".var", "app", "org.chromium.Chromium", "data", "pki", "nssdb"),
      ],
      name: "Chromium (Flatpak)",
      browser: "Chromium",
    },
    {
      sandbox: join(home, ".var", "app", "com.google.Chrome"),
      candidates: [
        join(home, ".var", "app", "com.google.Chrome", ".pki", "nssdb"),
        join(home, ".var", "app", "com.google.Chrome", "data", "pki", "nssdb"),
      ],
      name: "Google Chrome (Flatpak)",
      browser: "Google Chrome",
    },
  ];
  for (const browser of sandboxedChromium) {
    const allowed = await resolveSandbox(browser.sandbox, realHome);
    if (allowed === undefined) continue;
    const dir = await firstCert9Dir(browser.candidates);
    if (dir !== undefined && (await accept(dir, allowed))) {
      databases.push({ name: browser.name, browser: browser.browser, dir });
    }
  }

  // Native Firefox (~/.mozilla/firefox and $XDG_CONFIG_HOME/mozilla/firefox).
  const xdgConfig = resolveXdgDir(env.XDG_CONFIG_HOME, join(home, ".config"));
  let xdgLabel: string | undefined;
  await collectFirefoxPair({
    legacyRoot: join(home, ".mozilla", "firefox"),
    xdgRoot: join(xdgConfig, "mozilla", "firefox"),
    allowed: nativeAllowed,
    baseLabel: (name) => `Firefox (${name})`,
    xdgCollisionLabel: async (name) => {
      if (xdgLabel === undefined) xdgLabel = await firefoxXdgLabel(home, xdgConfig);
      return `Firefox (${name}, ${xdgLabel})`;
    },
    accept,
    out: databases,
  });

  // Snap Firefox (~/snap/firefox/common).
  const snapFirefox = join(home, "snap", "firefox", "common");
  const snapFirefoxAllowed = await resolveSandbox(snapFirefox, realHome);
  if (snapFirefoxAllowed !== undefined) {
    await collectFirefoxPair({
      legacyRoot: join(snapFirefox, ".mozilla", "firefox"),
      xdgRoot: join(snapFirefox, ".config", "mozilla", "firefox"),
      allowed: snapFirefoxAllowed,
      baseLabel: (name) => `Firefox (${name}, Snap)`,
      xdgCollisionLabel: async (name) => `Firefox (${name}, Snap ~/.config)`,
      accept,
      out: databases,
    });
  }

  // Flatpak Firefox (~/.var/app/org.mozilla.firefox).
  const flatpakFirefox = join(home, ".var", "app", "org.mozilla.firefox");
  const flatpakFirefoxAllowed = await resolveSandbox(flatpakFirefox, realHome);
  if (flatpakFirefoxAllowed !== undefined) {
    await collectFirefoxPair({
      legacyRoot: join(flatpakFirefox, ".mozilla", "firefox"),
      xdgRoot: join(flatpakFirefox, "config", "mozilla", "firefox"),
      allowed: flatpakFirefoxAllowed,
      baseLabel: (name) => `Firefox (${name}, Flatpak)`,
      xdgCollisionLabel: async (name) => `Firefox (${name}, Flatpak config)`,
      accept,
      out: databases,
    });
  }

  return databases;
};
