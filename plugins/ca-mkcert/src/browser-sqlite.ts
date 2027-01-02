import { Database, constants } from "bun:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isErrnoCode } from "@lando/sdk/errors";

export class BrowserDatabaseError extends Error {}

const regularFile = (path: string): boolean => {
  try {
    if (lstatSync(path).isFile()) return true;
    throw new BrowserDatabaseError(`Not a regular file: ${path}`);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return false;
    throw cause;
  }
};

export const scopedDatabaseFile = (path: string, allowed: (real: string) => boolean): string => {
  const real = realpathSync(path);
  if (!allowed(real) || !regularFile(real)) throw new BrowserDatabaseError(`Unsafe database file: ${path}`);
  return real;
};

const FLAGS = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW;

export const readBrowserSqlite = <A>(path: string, read: (db: Database) => A): A => {
  const walPresent = regularFile(`${path}-wal`);
  regularFile(`${path}-shm`);
  regularFile(`${path}-journal`);
  const query = (target: string, flags: number): A => {
    using db = new Database(target, flags);
    db.run("PRAGMA trusted_schema=OFF");
    db.run("PRAGMA busy_timeout=100");
    return db.transaction(() => read(db))();
  };
  try {
    return query(path, FLAGS);
  } catch (cause) {
    // A read-only directory cannot create -shm. Never ignore a WAL or fall back on SQLITE_BUSY.
    const readOnlyDirectory =
      isErrnoCode(cause, "SQLITE_READONLY_DIRECTORY") || isErrnoCode(cause, "SQLITE_READONLY_CANTLOCK");
    if (walPresent || !readOnlyDirectory || regularFile(`${path}-wal`)) throw cause;
    return query(`${pathToFileURL(path).href}?immutable=1`, FLAGS | constants.SQLITE_OPEN_URI);
  }
};

export const plainTableColumns = (db: Database, table: "Profiles" | "nssPublic" | "metaData") => {
  const entry = db
    .query<{ rootpage: unknown }, [string]>(
      "SELECT rootpage FROM main.sqlite_master WHERE name = ? COLLATE NOCASE AND type = 'table'",
    )
    .get(table);
  if (typeof entry?.rootpage !== "number" || entry.rootpage <= 0) {
    throw new BrowserDatabaseError(`Expected a plain ${table} table`);
  }
  const kind = db.query<{ type: string }, []>(`PRAGMA main.table_list("${table}")`).get()?.type;
  if (kind !== "table") throw new BrowserDatabaseError(`Expected a plain ${table} table`);
  const columns = db.query<{ name: string; hidden: number }, []>(`PRAGMA main.table_xinfo("${table}")`).all();
  if (columns.length === 0 || columns.some(({ hidden }) => hidden !== 0)) {
    throw new BrowserDatabaseError(`Expected ordinary columns in ${table}`);
  }
  return new Set(columns.map(({ name }) => name.toLowerCase()));
};
