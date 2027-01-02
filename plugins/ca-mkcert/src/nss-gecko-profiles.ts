/** Profile registrations in Gecko's INI and selectable-profile databases. */
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import { plainTableColumns, readBrowserSqlite, scopedDatabaseFile } from "./browser-sqlite.ts";

const SAFE_STORE_ID = /^[A-Za-z0-9._-]+$/u;

interface ProfileEntry {
  name?: string;
  path?: string;
  isRelative?: boolean;
  storeId?: string;
}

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

/**
 * `profiles.ini` only tracks the most recently used profile in a selectable group. The rest
 * are registered in Firefox 138+'s `Profile Groups/<storeID>.sqlite`.
 */
const profileGroupEntries = (
  root: string,
  storeIds: ReadonlySet<string>,
  allowed: (real: string) => boolean,
): ReadonlyArray<{ name: string; dir: string }> => {
  const found: Array<{ name: string; dir: string }> = [];
  for (const storeId of storeIds) {
    if (!SAFE_STORE_ID.test(storeId)) continue;
    let rows: ReadonlyArray<{ path: unknown; name: unknown }>;
    try {
      const realDb = scopedDatabaseFile(join(root, "Profile Groups", `${storeId}.sqlite`), allowed);
      rows = readBrowserSqlite(realDb, (db) => {
        const columns = plainTableColumns(db, "Profiles");
        return columns.has("path") && columns.has("name")
          ? db
              .query<{ path: unknown; name: unknown }, []>("SELECT path AS path, name AS name FROM Profiles")
              .all()
          : [];
      });
    } catch {
      continue;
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

export const geckoDatabasesFromRoot = async (
  root: string,
  allowed: (real: string) => boolean,
): Promise<ReadonlyArray<{ name: string; dir: string }>> => {
  const realIni = await realpath(join(root, "profiles.ini")).catch(() => undefined);
  if (
    realIni === undefined ||
    !allowed(realIni) ||
    !(await stat(realIni).then(
      (file) => file.isFile(),
      () => false,
    ))
  )
    return [];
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
  return [...found, ...profileGroupEntries(root, storeIds, allowed)];
};
