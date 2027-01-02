import { Database, constants } from "bun:sqlite";
import { closeSync, constants as fsFlags, lstatSync, openSync, readSync, realpathSync } from "node:fs";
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
  const header = Buffer.alloc(2);
  const fd = openSync(path, fsFlags.O_RDONLY | fsFlags.O_NOFOLLOW | fsFlags.O_NONBLOCK);
  try {
    readSync(fd, header, 0, header.length, 18);
  } finally {
    closeSync(fd);
  }
  const walPresent = regularFile(`${path}-wal`);
  const shmPresent = regularFile(`${path}-shm`);
  regularFile(`${path}-journal`);
  if (walPresent && !shmPresent) {
    // SQLITE_OPEN_READONLY can still create the shared-memory file for an existing WAL.
    throw new BrowserDatabaseError("The database has a WAL but no shared-memory file");
  }
  // SQLite otherwise creates -wal and -shm for a closed WAL database, even with READONLY.
  const immutable = header[0] === 2 && header[1] === 2 && !walPresent;
  using db = immutable
    ? new Database(`${pathToFileURL(path).href}?immutable=1`, FLAGS | constants.SQLITE_OPEN_URI)
    : new Database(path, FLAGS);
  db.run("PRAGMA trusted_schema=OFF");
  db.run("PRAGMA busy_timeout=100");
  return db.transaction(() => read(db))();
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
