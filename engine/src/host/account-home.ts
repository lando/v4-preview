/**
 * An account's home directory by uid, the one answer setup's planner and the root-owned walker
 * share. It asks the account database through `getent passwd <uid>` and falls back to
 * `/etc/passwd` when no `getent` runs. It never reads `HOME`.
 */
import {
  type AccountDatabaseHost,
  getentPath,
  passwdEntries,
  systemAccountDatabaseHost,
} from "@lando/paths/account-database";

export type AccountHomeHost = Pick<AccountDatabaseHost, "exists" | "run" | "readPasswd">;

export const homeOfUid = (
  uid: number,
  host: AccountHomeHost = systemAccountDatabaseHost,
): string | undefined => {
  if (!Number.isSafeInteger(uid) || uid < 0) return undefined;
  const getent = getentPath(host);
  const listed = getent === undefined ? undefined : host.run([getent, "passwd", String(uid)]);
  const text = listed ?? host.readPasswd();
  if (text === undefined) return undefined;
  const home = passwdEntries(text).find((entry) => entry.uid === uid)?.home;
  return home === undefined || home.length === 0 ? undefined : home;
};
