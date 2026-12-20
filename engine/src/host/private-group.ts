/**
 * Whether group-write on an entry grants anyone besides its owner access. Ubuntu gives each
 * user a private group named after them and defaults to umask `0002`, so a user's own
 * directories and files are routinely `0775`/`0664` owned by `user:user`; that group-write
 * reaches nobody else, while group-write by a shared group (`users`, macOS `staff`) does.
 *
 * The proof is deliberately narrow and fails closed. The group must be the owner's primary
 * group, be named after the owner (the user-private-group convention, which a shared primary
 * group never satisfies), list no supplementary member besides the owner under any entry for
 * its gid, and no other account may claim it as a primary group or carry the owner's name.
 * That last check needs a full passwd listing, so where enumeration is unavailable (sssd
 * without enumeration, a slow or huge directory) the answer is no, as it was before this
 * predicate existed. A `getent` that is present but cannot answer is never second-guessed
 * from local files, which could hide directory members. Answers are cached per host for a
 * minute: ancestry checks ask once per component, and membership does not change under a
 * single command, but a long-lived process re-proves rather than trusting a stale answer.
 *
 * Known limits, shared with every mode-bit check: POSIX ACLs can grant write to named users
 * invisibly here, and on idmapped mounts (NFS root-squash, user-namespace mapping) the gid
 * in `stat` is a mapped id whose local membership says nothing about the enforcing side.
 * macOS has no `getent` and only stub `/etc` files, so it fails closed there; its default
 * `staff` group is shared, so that is the correct answer until a directory-service proof
 * exists.
 */
import {
  type AccountDatabaseHost,
  getentPath,
  passwdEntries,
  systemAccountDatabaseHost,
} from "./account-database.ts";

export type PrivateGroupHost = AccountDatabaseHost;

const validId = (id: number): boolean => Number.isSafeInteger(id) && id >= 0 && id < 0xffffffff;

/** Every group entry for `gid`; duplicates count, because `initgroups` scans them all. */
const groupEntries = (text: string, gid: number): Array<{ name: string; members: string[] }> =>
  text.split("\n").flatMap((line) => {
    const fields = line.split(":");
    const [name, , groupGid, members] = fields;
    if (fields.length < 4 || name === undefined || name.length === 0 || groupGid !== String(gid)) return [];
    return [{ name, members: members === undefined || members.length === 0 ? [] : members.split(",") }];
  });

const provePrivateGroup = (uid: number, gid: number, host: PrivateGroupHost): boolean => {
  if (!validId(uid) || !validId(gid)) return false;
  const getent = getentPath(host);
  const userText = getent === undefined ? host.readPasswd() : host.run([getent, "passwd", String(uid)]);
  // Full listings, not single lookups: a `getent group <gid>` record hides duplicate-gid
  // entries that `initgroups` honors, and the passwd listing vetoes another primary claimant
  // and another account with the owner's name, neither of which a single lookup can see.
  // Each is enumerated at most once per host and gets a short timeout, because its absence
  // already fails closed.
  const groupText = getent === undefined ? host.readGroup() : listing(host, getent, "group");
  const passwd = getent === undefined ? userText : listing(host, getent, "passwd");
  if (userText === undefined || groupText === undefined || passwd === undefined) return false;
  const owner = passwdEntries(userText).find((entry) => entry.uid === uid);
  const groups = groupEntries(groupText, gid);
  if (owner === undefined || groups.length === 0) return false;
  if (owner.gid !== gid) return false;
  if (groups.some((group) => group.name !== owner.name)) return false;
  if (groups.some((group) => group.members.some((member) => member !== owner.name))) return false;
  const entries = passwdEntries(passwd);
  // A listing that does not contain the owner is partial (sssd without enumeration exits 0
  // with only local accounts), so its silence about peers proves nothing.
  if (!entries.some((entry) => entry.uid === uid && entry.name === owner.name && entry.gid === gid))
    return false;
  return entries.every(
    (entry) =>
      (entry.gid !== gid || entry.uid === uid) &&
      (entry.uid !== uid || entry.name === owner.name) &&
      (entry.name !== owner.name || entry.uid === uid),
  );
};

const CACHE_TTL_MS = 60_000;
const cache = new WeakMap<PrivateGroupHost, Map<string, { answer: boolean; at: number }>>();
const listings = new WeakMap<PrivateGroupHost, Map<string, { text: string | undefined; at: number }>>();

const listing = (
  host: PrivateGroupHost,
  getent: string,
  database: "passwd" | "group",
): string | undefined => {
  let byDatabase = listings.get(host);
  if (byDatabase === undefined) {
    byDatabase = new Map();
    listings.set(host, byDatabase);
  }
  const cached = byDatabase.get(database);
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.text;
  const text = host.run([getent, database], 1_000);
  byDatabase.set(database, { text, at: Date.now() });
  return text;
};

/** Whether `gid` is `uid`'s user-private group, so its write bit reaches only that user. */
export const groupIsPrivateTo = (
  uid: number,
  gid: number,
  host: PrivateGroupHost = systemAccountDatabaseHost,
): boolean => {
  let answers = cache.get(host);
  if (answers === undefined) {
    answers = new Map();
    cache.set(host, answers);
  }
  const key = `${uid}:${gid}`;
  const cached = answers.get(key);
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.answer;
  const answer = provePrivateGroup(uid, gid, host);
  answers.set(key, { answer, at: Date.now() });
  return answer;
};

/**
 * Whether nobody besides `uid` (and root, who needs no permission bit) can write an entry
 * with this `mode` and group: world-write never qualifies, and group-write qualifies only
 * through the user's private group. Callers that also accept a sticky directory, where
 * others may create entries but not rename the owner's, apply that exemption themselves.
 */
export const writeAccessIsPrivate = (
  mode: number | bigint,
  uid: number,
  gid: number | bigint,
  host: PrivateGroupHost = systemAccountDatabaseHost,
): boolean => {
  if (typeof mode === "number" && !Number.isInteger(mode)) return false;
  const bits = Number(BigInt(mode) & 0o7777n);
  if ((bits & 0o002) !== 0) return false;
  if ((bits & 0o020) === 0) return true;
  const group = Number(gid);
  return Number.isSafeInteger(group) && groupIsPrivateTo(uid, group, host);
};
