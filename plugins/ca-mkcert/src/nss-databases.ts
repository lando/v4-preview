/** Scope, label, and deduplicate each existing browser NSS database. */
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";

import type { HostEnv } from "./homebrew-trust.ts";
import { CHROMIUM_INSTALLS, PACKAGE_CONFIG_DIR, geckoProfileRoots } from "./nss-browser-layouts.ts";
import { geckoDatabasesFromRoot } from "./nss-gecko-profiles.ts";

export interface NssDatabase {
  readonly name: string;
  readonly browser: string;
  readonly dir: string;
  readonly inUse: boolean;
  readonly allowed: (real: string) => boolean;
}

/** Root-owned: uninstall names it, but setup never writes it. */
export const SYSTEM_NSS_DATABASE = "/etc/pki/nssdb";

const resolveXdgDir = (configured: string | undefined, fallback: string): string =>
  configured !== undefined && isAbsolute(configured) ? join(configured, ".") : fallback;

const within = (candidate: string, dir: string): boolean =>
  candidate === dir || candidate.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/** Native browser storage: inside `home`, outside Snap (`~/snap`), Flatpak (`~/.var`), and `/etc`. */
const inNativeScope = (candidate: string, home: string): boolean =>
  within(candidate, home) &&
  !within(candidate, join(home, "snap")) &&
  !within(candidate, join(home, ".var")) &&
  !within(candidate, "/etc");

/** Whether `key4.db` is absent or resolves in scope. A dangling link isn't a missing key file. */
const key4InScope = async (dir: string, allowed: NssDatabase["allowed"]): Promise<boolean> => {
  const key4 = join(dir, "key4.db");
  const real = await realpath(key4).catch(() => undefined);
  if (real !== undefined) return allowed(real);
  return lstat(key4).then(
    () => false,
    (cause) => isErrnoCode(cause, "ENOENT"),
  );
};

interface NssCandidate extends NssDatabase {
  readonly realDir: string;
}

const candidate = async (database: NssDatabase): Promise<ReadonlyArray<NssCandidate>> => {
  const { dir, allowed } = database;
  const [realDir, realCert9] = await Promise.all([
    realpath(dir).catch(() => undefined),
    realpath(join(dir, "cert9.db")).catch(() => undefined),
  ]);
  if (realDir === undefined || realCert9 === undefined || !allowed(realDir) || !allowed(realCert9)) return [];
  const regular = await stat(realCert9).then(
    (file) => file.isFile(),
    () => false,
  );
  return regular && (await key4InScope(dir, allowed)) ? [{ ...database, realDir }] : [];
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

/** Reject symlinks that widen the sandbox root outside its expected path under `realHome`. */
const resolveSandbox = async (
  home: string,
  sandboxSegments: ReadonlyArray<string>,
  realHome: string,
): Promise<NssDatabase["allowed"] | undefined> => {
  const expectedSandbox = join(realHome, ...sandboxSegments);
  const allowed = (real: string) =>
    within(real, expectedSandbox) && within(real, realHome) && !within(real, "/etc");
  const realSandbox = await realpath(join(home, ...sandboxSegments)).catch(() => undefined);
  return realSandbox !== undefined && allowed(realSandbox) ? allowed : undefined;
};

const chromiumCandidates = async (
  dirs: ReadonlyArray<string>,
  identity: Pick<NssDatabase, "name" | "browser" | "allowed">,
): Promise<ReadonlyArray<NssCandidate>> =>
  (await Promise.all(dirs.map((dir) => candidate({ ...identity, dir, inUse: true }))))
    .flat()
    .map((db, index) => ({ ...db, inUse: index === 0 }));

const profileFolders = async (
  root: string,
  identity: Pick<NssDatabase, "browser" | "allowed">,
): Promise<ReadonlyArray<NssCandidate>> => {
  const real = await realpath(root).catch(() => undefined);
  if (real === undefined || !identity.allowed(real)) return [];
  const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
  const names = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map(({ name }) => name);
  return (
    await Promise.all(
      names.sort().map((name) =>
        candidate({
          ...identity,
          name: `${identity.browser} (${name})`,
          dir: join(root, name),
          inUse: false,
        }),
      ),
    )
  ).flat();
};

const linuxCandidates = async (env: HostEnv, home: string, realHome: string) => {
  const nativeAllowed = (real: string) => inNativeScope(real, realHome);
  const xdgData = resolveXdgDir(env.XDG_DATA_HOME, join(home, ".local", "share"));
  const xdgConfig = resolveXdgDir(env.XDG_CONFIG_HOME, join(home, ".config"));

  const [nativeChromium, sandboxedChromium, geckoPairs] = await Promise.all([
    chromiumCandidates([join(home, ".pki", "nssdb"), join(xdgData, "pki", "nssdb")], {
      name: "Chrome and Chromium-based browsers",
      browser: "Chrome or your Chromium-based browser",
      allowed: nativeAllowed,
    }),
    Promise.all(
      CHROMIUM_INSTALLS.map(async ({ sandbox, candidates, browser, packageLabel }) => {
        const allowed = await resolveSandbox(home, sandbox, realHome);
        if (allowed === undefined) return [];
        return chromiumCandidates(
          candidates.map((rel) => join(home, ...sandbox, ...rel)),
          { name: `${browser} (${packageLabel})`, browser, allowed },
        );
      }),
    ),
    Promise.all(
      geckoProfileRoots(home, xdgConfig).map(async (install) => {
        const allowed =
          install.packaging === undefined
            ? nativeAllowed
            : await resolveSandbox(home, install.packaging.sandbox, realHome);
        if (allowed === undefined) return undefined;
        const identity = { browser: install.browser, allowed };
        const [legacy, xdg, unregisteredLegacy, unregisteredXdg] = await Promise.all([
          geckoDatabasesFromRoot(install.legacyRoot, allowed),
          install.xdgRoot === undefined ? [] : geckoDatabasesFromRoot(install.xdgRoot, allowed),
          profileFolders(install.legacyRoot, identity),
          install.xdgRoot === undefined ? [] : profileFolders(install.xdgRoot, identity),
        ]);
        return { install, allowed, legacy, xdg, unregistered: [...unregisteredLegacy, ...unregisteredXdg] };
      }),
    ),
  ]);

  const chromium = [...nativeChromium, ...sandboxedChromium.flat()];
  const databases = chromium.filter(({ inUse }) => inUse);
  const inactive = chromium.filter(({ inUse }) => !inUse);
  const seen = new Set(databases.map(({ realDir }) => realDir));
  const add = async (db: NssDatabase): Promise<boolean> => {
    const [resolved] = await candidate(db);
    if (resolved === undefined || seen.has(resolved.realDir)) return false;
    seen.add(resolved.realDir);
    databases.push(resolved);
    return true;
  };
  for (const pair of geckoPairs) {
    if (pair === undefined) continue;
    const { browser, packaging } = pair.install;
    const label = packaging?.label;
    const suffix = label === undefined ? "" : `, ${label}`;
    const identity = { browser, allowed: pair.allowed, inUse: true };
    const legacyNames = new Set<string>();
    for (const { name, dir } of pair.legacy) {
      if (await add({ ...identity, name: `${browser} (${name}${suffix})`, dir })) legacyNames.add(name);
    }
    for (const { name, dir } of pair.xdg) {
      let xdgSuffix = suffix;
      if (legacyNames.has(name)) {
        const configLabel =
          label === undefined
            ? await geckoXdgLabel(home, xdgConfig)
            : `${label} ${PACKAGE_CONFIG_DIR[label]}`;
        xdgSuffix = `, ${configLabel}`;
      }
      await add({ ...identity, name: `${browser} (${name}${xdgSuffix})`, dir });
    }
    inactive.push(...pair.unregistered);
  }
  return [...databases, ...inactive];
};

/** One inventory keyed by real directory, with the in-use spelling preferred over cleanup-only aliases. */
export const inventoryNssDatabases = async (
  env: HostEnv,
  platform: string,
): Promise<ReadonlyArray<NssDatabase>> => {
  if (platform !== "linux" && platform !== "wsl" && platform !== "darwin") return [];
  const home = env.HOME;
  const realHome =
    home === undefined || !isAbsolute(home) ? undefined : await realpath(home).catch(() => undefined);
  const browser =
    home === undefined || realHome === undefined
      ? []
      : platform === "darwin"
        ? await profileFolders(join(home, "Library", "Application Support", "Firefox", "Profiles"), {
            browser: "Firefox",
            allowed: (real) => inNativeScope(real, realHome),
          })
        : await linuxCandidates(env, home, realHome);
  const system =
    platform === "darwin"
      ? []
      : await candidate({
          dir: SYSTEM_NSS_DATABASE,
          name: "System NSS database",
          browser: "your browser",
          inUse: false,
          allowed: (real) => within(real, SYSTEM_NSS_DATABASE),
        });
  const unique = new Map<string, NssDatabase>();
  for (const { realDir, ...db } of [...browser, ...system]) {
    if (!unique.has(realDir)) unique.set(realDir, db);
  }
  return [...unique.values()];
};
