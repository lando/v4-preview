/**
 * The NSS databases Linux browsers read their certificate trust from. Discovery only reads the
 * filesystem: it never creates a database. Chromium-based browsers share one database per user (or
 * per Snap / Flatpak sandbox); Firefox and the Gecko browsers in `GECKO_BROWSERS` keep one per
 * profile under a legacy home folder, an optional XDG config folder, and their Flatpak sandboxes
 * (Firefox also has Snap), including profiles registered in `Profile Groups/<storeID>.sqlite`. Each
 * database must contain `cert9.db` and stay inside its own home or sandbox boundary; the
 * system-wide `/etc/pki/nssdb` and legacy `cert8.db` (DBM) databases are out of scope.
 */
import { Database, constants } from "bun:sqlite";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path, { basename, isAbsolute, join, posix } from "node:path";
import { pathToFileURL } from "node:url";

import type { HostEnv } from "./homebrew-trust.ts";

export interface NssDatabase {
  /** Row name, e.g. `Brave (Snap)` or `Firefox (default-release)`. */
  readonly name: string;
  /** The browser to close or restart, in prose. */
  readonly browser: string;
  /** The database directory; certutil addresses it as `sql:<dir>`. */
  readonly dir: string;
}

export interface LinuxUninstallNssTargets {
  /** Chromium-family NSS databases plus legacy `/etc/pki/nssdb`. */
  readonly databases: ReadonlyArray<string>;
  /**
   * Gecko-browser profile root directories whose immediate subdirectories may hold `cert9.db`
   * (including profiles that never wrote `profiles.ini`).
   */
  readonly geckoRoots: ReadonlyArray<string>;
}

type PathApi = Pick<typeof posix, "isAbsolute" | "join" | "sep">;
type PathSegments = ReadonlyArray<string>;

/** Root-owned: uninstall names it, but setup never writes it. */
export const SYSTEM_NSS_DATABASE = "/etc/pki/nssdb";

const SAFE_STORE_ID = /^[A-Za-z0-9._-]+$/u;
const SQLITE_READONLY_FLAGS = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW;

interface ChromiumBrowser {
  readonly name: string;
  readonly snap?: string;
  readonly flatpakId: string;
}

const CHROMIUM_BROWSERS: ReadonlyArray<ChromiumBrowser> = [
  { name: "Chromium", snap: "chromium", flatpakId: "org.chromium.Chromium" },
  { name: "Google Chrome", flatpakId: "com.google.Chrome" },
  { name: "Brave", snap: "brave", flatpakId: "com.brave.Browser" },
  { name: "Microsoft Edge", flatpakId: "com.microsoft.Edge" },
  { name: "Opera", snap: "opera", flatpakId: "com.opera.Opera" },
  { name: "Vivaldi", snap: "vivaldi", flatpakId: "com.vivaldi.Vivaldi" },
  { name: "ungoogled-chromium", flatpakId: "io.github.ungoogled_software.ungoogled_chromium" },
];

type PackageLabel = "Snap" | "Flatpak";
const PACKAGE_CONFIG_DIR = { Snap: ".config", Flatpak: "config" } as const;

interface ChromiumInstall {
  readonly browser: string;
  readonly packageLabel: PackageLabel;
  readonly sandbox: PathSegments;
  readonly candidates: ReadonlyArray<PathSegments>;
}

const CHROMIUM_INSTALLS: ReadonlyArray<ChromiumInstall> = CHROMIUM_BROWSERS.flatMap(
  ({ name, snap, flatpakId }): readonly ChromiumInstall[] => [
    ...(snap === undefined
      ? []
      : [
          {
            browser: name,
            packageLabel: "Snap",
            sandbox: ["snap", snap],
            candidates: [
              ["current", ".pki", "nssdb"],
              ["current", ".local", "share", "pki", "nssdb"],
            ],
          } satisfies ChromiumInstall,
        ]),
    {
      browser: name,
      packageLabel: "Flatpak",
      sandbox: [".var", "app", flatpakId],
      candidates: [
        [".pki", "nssdb"],
        ["data", "pki", "nssdb"],
      ],
    } satisfies ChromiumInstall,
  ],
);

interface GeckoBrowser {
  readonly name: string;
  /** Profile root under `$HOME`, e.g. `.mozilla/firefox` or `.zen`. */
  readonly legacy: PathSegments;
  /** Profile root under `$XDG_CONFIG_HOME`; omitted when the browser has none. */
  readonly xdg?: PathSegments;
  /** Flatpak application id; profiles live under `~/.var/app/<id>/`. */
  readonly flatpakId: string;
  /** Snap name; profiles live under `~/snap/<name>/common/`. */
  readonly snap?: string;
}

/** Firefox plus Gecko forks that keep the same per-profile NSS layout. One table for discovery and uninstall. */
const GECKO_BROWSERS: ReadonlyArray<GeckoBrowser> = [
  {
    name: "Firefox",
    legacy: [".mozilla", "firefox"],
    xdg: ["mozilla", "firefox"],
    flatpakId: "org.mozilla.firefox",
    snap: "firefox",
  },
  {
    name: "Zen",
    legacy: [".zen"],
    xdg: ["zen"],
    flatpakId: "app.zen_browser.zen",
  },
  {
    name: "LibreWolf",
    legacy: [".librewolf"],
    xdg: ["librewolf", "librewolf"],
    flatpakId: "io.gitlab.librewolf-community",
  },
  {
    name: "Floorp",
    legacy: [".floorp"],
    xdg: ["floorp"],
    flatpakId: "one.ablaze.floorp",
  },
  {
    name: "Waterfox",
    legacy: [".waterfox"],
    flatpakId: "net.waterfox.waterfox",
  },
];

interface GeckoProfileRoot {
  readonly browser: string;
  readonly legacyRoot: string;
  readonly xdgRoot: string | undefined;
  readonly packaging?: { readonly sandbox: PathSegments; readonly label: PackageLabel };
}

const geckoProfileRoots = (
  home: string,
  xdgConfig: string,
  join: PathApi["join"],
): ReadonlyArray<GeckoProfileRoot> =>
  GECKO_BROWSERS.flatMap(({ name, legacy, xdg, snap, flatpakId }): ReadonlyArray<GeckoProfileRoot> => {
    const packaged = (sandbox: PathSegments, label: PackageLabel): GeckoProfileRoot => ({
      browser: name,
      legacyRoot: join(home, ...sandbox, ...legacy),
      xdgRoot: xdg === undefined ? undefined : join(home, ...sandbox, PACKAGE_CONFIG_DIR[label], ...xdg),
      packaging: { sandbox, label },
    });
    return [
      {
        browser: name,
        legacyRoot: join(home, ...legacy),
        xdgRoot: xdg === undefined ? undefined : join(xdgConfig, ...xdg),
      },
      ...(snap === undefined ? [] : [packaged(["snap", snap, "common"], "Snap")]),
      packaged([".var", "app", flatpakId], "Flatpak"),
    ];
  });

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
  name?: string;
  path?: string;
  isRelative?: boolean;
  storeId?: string;
}

/** The `[Profile*]` sections of a Gecko `profiles.ini`. */
const parseProfilesIni = (text: string): ReadonlyArray<ProfileEntry> => {
  const profiles: ProfileEntry[] = [];
  let current: ProfileEntry | undefined;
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

/** Whether `key4.db` is absent or resolves in scope. certutil would create a dangling link's target. */
const key4InScope = async (dir: string, allowed: (real: string) => boolean): Promise<boolean> => {
  const key4 = join(dir, "key4.db");
  const real = await realpath(key4).catch(() => undefined);
  if (real !== undefined) return allowed(real);
  return lstat(key4).then(
    () => false,
    () => true,
  );
};

const resolveCert9Dir = async (
  dir: string,
  allowed: (real: string) => boolean,
): Promise<string | undefined> => {
  const [realDir, realCert9] = await Promise.all([
    realpath(dir).catch(() => undefined),
    realpath(join(dir, "cert9.db")).catch(() => undefined),
  ]);
  if (
    realDir === undefined ||
    realCert9 === undefined ||
    !allowed(realDir) ||
    !allowed(realCert9) ||
    !(await isFile(realCert9)) ||
    !(await key4InScope(dir, allowed))
  ) {
    return undefined;
  }
  return realDir;
};

const firstCert9Dir = async (
  candidates: ReadonlyArray<string>,
  allowed: (real: string) => boolean,
): Promise<{ readonly dir: string; readonly realDir: string } | undefined> => {
  const resolved = await Promise.all(candidates.map((dir) => resolveCert9Dir(dir, allowed)));
  const index = resolved.findIndex((realDir) => realDir !== undefined);
  if (index < 0) return undefined;
  const dir = candidates[index];
  const realDir = resolved[index];
  return dir !== undefined && realDir !== undefined ? { dir, realDir } : undefined;
};

const queryProfileGroupRows = (
  target: string,
  flags: number,
): ReadonlyArray<{ path?: unknown; name?: unknown }> => {
  const db = new Database(target, flags);
  try {
    db.run("PRAGMA busy_timeout = 1000");
    return db.query('SELECT "path" AS path, "name" AS name FROM "Profiles"').all() as ReadonlyArray<{
      path?: unknown;
      name?: unknown;
    }>;
  } finally {
    db.close();
  }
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
    if (!SAFE_STORE_ID.test(storeId)) continue;
    const realDb = await realpath(join(root, "Profile Groups", `${storeId}.sqlite`)).catch(() => undefined);
    if (realDb === undefined || !allowed(realDb) || !(await isFile(realDb))) continue;
    let rows: ReadonlyArray<{ path?: unknown; name?: unknown }>;
    try {
      rows = queryProfileGroupRows(realDb, SQLITE_READONLY_FLAGS);
    } catch {
      // Read-only directories without a WAL file can still be opened immutably without creating -shm.
      if (await isFile(`${realDb}-wal`)) continue;
      try {
        rows = queryProfileGroupRows(
          `${pathToFileURL(realDb).href}?immutable=1`,
          SQLITE_READONLY_FLAGS | constants.SQLITE_OPEN_URI,
        );
      } catch {
        continue;
      }
    }
    for (const row of rows) {
      if (typeof row.path !== "string" || row.path.length === 0) continue;
      const dir = join(isAbsolute(row.path) ? row.path : join(root, row.path), ".");
      const trimmedName = typeof row.name === "string" ? row.name.trim() : "";
      found.push({ name: trimmedName.length > 0 ? trimmedName : basename(dir), dir });
    }
  }
  return found;
};

const geckoDatabasesFromRoot = async (
  root: string,
  allowed: (real: string) => boolean,
): Promise<ReadonlyArray<{ name: string; dir: string }>> => {
  const realIni = await realpath(join(root, "profiles.ini")).catch(() => undefined);
  if (realIni === undefined || !allowed(realIni) || !(await isFile(realIni))) return [];
  const ini = await readFile(realIni, "utf8").catch(() => undefined);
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
    const profileName = entry.name !== undefined && entry.name.length > 0 ? entry.name : basename(dir);
    found.push({ name: profileName, dir });
  }
  if (storeIds.size > 0) {
    found.push(...(await profileGroupEntries(root, storeIds, allowed)));
  }
  return found;
};

const geckoXdgLabel = async (home: string, xdgConfig: string): Promise<string> => {
  const defaultConfig = join(home, ".config");
  if (xdgConfig === defaultConfig) return "~/.config";
  const [realXdg, realDefault] = await Promise.all([
    realpath(xdgConfig).catch(() => undefined),
    realpath(defaultConfig).catch(() => undefined),
  ]);
  return realXdg !== undefined && realXdg === realDefault ? "~/.config" : xdgConfig;
};

/**
 * Resolve a sandboxed browser base directory under `realHome`. Rejects symlinks that widen the
 * sandbox root outside its expected canonical path under `realHome`.
 */
const resolveSandbox = async (
  home: string,
  sandboxSegments: PathSegments,
  realHome: string,
): Promise<((real: string) => boolean) | undefined> => {
  const expectedSandbox = join(realHome, ...sandboxSegments);
  const realSandbox = await realpath(join(home, ...sandboxSegments)).catch(() => undefined);
  if (realSandbox === undefined || !inSandboxScope(realSandbox, expectedSandbox, realHome)) return undefined;
  return (real: string) => inSandboxScope(real, expectedSandbox, realHome);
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
  sandboxSegments: PathSegments,
  home: string,
  realHome: string | undefined,
): Promise<string | undefined> => {
  const posixSandbox = posix.join(home, ...sandboxSegments);
  if (realHome !== undefined) {
    const expectedSandbox = join(realHome, ...sandboxSegments);
    const [realSandbox, realCandidate] = await Promise.all([
      realpath(posixSandbox).catch(() => undefined),
      realpath(candidate).catch(() => undefined),
    ]);
    if (realSandbox !== undefined && !inSandboxScope(realSandbox, expectedSandbox, realHome)) {
      return undefined;
    }
    if (realCandidate !== undefined) {
      return inSandboxScope(realCandidate, expectedSandbox, realHome) ? candidate : undefined;
    }
  }
  return inSandboxScope(candidate, posixSandbox, home, posix) ? candidate : undefined;
};

/**
 * Every Linux NSS database and Gecko profile root that uninstall should inspect for manual
 * cleanup. Covers native, XDG, Snap, and Flatpak browsers plus legacy `/etc/pki/nssdb`. Paths use
 * posix separators, matching uninstall's other Linux candidates. Uninstall prints `certutil -D`
 * commands for these directories; it does not remove them.
 */
export const linuxUninstallNssTargets = async (
  home: string,
  env: HostEnv,
): Promise<LinuxUninstallNssTargets> => {
  const realHome = await realpath(home).catch(() => undefined);
  const xdgData = resolveXdgDir(env.XDG_DATA_HOME, posix.join(home, ".local", "share"), posix);
  const xdgConfig = resolveXdgDir(env.XDG_CONFIG_HOME, posix.join(home, ".config"), posix);

  const [nativeDbs, sandboxDbs, geckoDirs] = await Promise.all([
    Promise.all([
      scopedNativePosix(posix.join(home, ".pki", "nssdb"), home, realHome),
      scopedNativePosix(posix.join(xdgData, "pki", "nssdb"), home, realHome),
    ]),
    Promise.all(
      CHROMIUM_INSTALLS.flatMap(({ sandbox, candidates }) =>
        candidates.map((rel) =>
          scopedSandboxPosix(posix.join(home, ...sandbox, ...rel), sandbox, home, realHome),
        ),
      ),
    ),
    Promise.all(
      geckoProfileRoots(home, xdgConfig, posix.join).flatMap(({ legacyRoot, xdgRoot, packaging }) => {
        const dirs = xdgRoot === undefined ? [legacyRoot] : [legacyRoot, xdgRoot];
        return dirs.map((dir) =>
          packaging === undefined
            ? scopedNativePosix(dir, home, realHome)
            : scopedSandboxPosix(dir, packaging.sandbox, home, realHome),
        );
      }),
    ),
  ]);

  const keep = (items: ReadonlyArray<string | undefined>): ReadonlyArray<string> =>
    items.filter((item): item is string => item !== undefined);

  return {
    databases: [...keep(nativeDbs), ...keep(sandboxDbs), SYSTEM_NSS_DATABASE],
    geckoRoots: keep(geckoDirs),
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

  const nativeAllowed = (real: string) => inNativeScope(real, realHome);
  const xdgData = resolveXdgDir(env.XDG_DATA_HOME, join(home, ".local", "share"));
  const xdgConfig = resolveXdgDir(env.XDG_CONFIG_HOME, join(home, ".config"));

  const [nativeChromium, sandboxedChromium, geckoPairs] = await Promise.all([
    firstCert9Dir([join(home, ".pki", "nssdb"), join(xdgData, "pki", "nssdb")], nativeAllowed),
    Promise.all(
      CHROMIUM_INSTALLS.map(async ({ sandbox, candidates, browser, packageLabel }) => {
        const allowed = await resolveSandbox(home, sandbox, realHome);
        if (allowed === undefined) return undefined;
        const found = await firstCert9Dir(
          candidates.map((rel) => join(home, ...sandbox, ...rel)),
          allowed,
        );
        return found === undefined ? undefined : { browser, packageLabel, ...found };
      }),
    ),
    Promise.all(
      geckoProfileRoots(home, xdgConfig, join).map(async (install) => {
        const allowed =
          install.packaging === undefined
            ? nativeAllowed
            : await resolveSandbox(home, install.packaging.sandbox, realHome);
        if (allowed === undefined) return undefined;
        const [legacy, xdg] = await Promise.all([
          geckoDatabasesFromRoot(install.legacyRoot, allowed),
          install.xdgRoot === undefined ? [] : geckoDatabasesFromRoot(install.xdgRoot, allowed),
        ]);
        return { install, allowed, legacy, xdg };
      }),
    ),
  ]);

  const seen = new Set<string>();
  const acceptReal = (realDir: string): boolean => {
    if (seen.has(realDir)) return false;
    seen.add(realDir);
    return true;
  };
  const accept = async (dir: string, allowed: (real: string) => boolean): Promise<boolean> => {
    const realDir = await resolveCert9Dir(dir, allowed);
    return realDir !== undefined && acceptReal(realDir);
  };

  const databases: NssDatabase[] = [];
  if (nativeChromium !== undefined && acceptReal(nativeChromium.realDir)) {
    databases.push({
      name: "Chrome and Chromium-based browsers",
      browser: "Chrome or your Chromium-based browser",
      dir: nativeChromium.dir,
    });
  }
  for (const found of sandboxedChromium) {
    if (found === undefined || !acceptReal(found.realDir)) continue;
    databases.push({
      name: `${found.browser} (${found.packageLabel})`,
      browser: found.browser,
      dir: found.dir,
    });
  }
  for (const pair of geckoPairs) {
    if (pair === undefined) continue;
    const { browser, packaging } = pair.install;
    const label = packaging?.label;
    const suffix = label === undefined ? "" : `, ${label}`;
    const legacyNames = new Set<string>();
    for (const { name, dir } of pair.legacy) {
      if (!(await accept(dir, pair.allowed))) continue;
      legacyNames.add(name);
      databases.push({ name: `${browser} (${name}${suffix})`, browser, dir });
    }
    for (const { name, dir } of pair.xdg) {
      if (!(await accept(dir, pair.allowed))) continue;
      let xdgSuffix = suffix;
      if (legacyNames.has(name)) {
        const configLabel =
          label === undefined
            ? await geckoXdgLabel(home, xdgConfig)
            : `${label} ${PACKAGE_CONFIG_DIR[label]}`;
        xdgSuffix = `, ${configLabel}`;
      }
      databases.push({ name: `${browser} (${name}${xdgSuffix})`, browser, dir });
    }
  }

  return databases;
};
