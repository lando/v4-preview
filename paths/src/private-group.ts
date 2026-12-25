/**
 * Tri-state proof that a group is its owner's user-private group, behind every host write-safety
 * check's group-write exemption. `private` requires complete account data proving the owner's
 * primary group is named after the owner, its only supplementary member is the owner under every
 * entry for its gid, and no other account claims it as a primary group or carries the owner's
 * name; `shared` requires complete data proving another account can use it; anything unavailable,
 * partial, timed out, or absent (macOS stub `/etc` files, whose default `staff` group is shared)
 * is `unproven` and fails closed. A broken `getent` is never second-guessed from local files.
 * Answers are cached per host for a minute; a positive verdict expires with its oldest evidence.
 * Limits shared with every mode-bit check: POSIX ACLs can grant write invisibly, and idmapped
 * mounts map gids whose local membership proves nothing about the enforcing side.
 */
import {
  type AccountDatabaseHost,
  getentPath,
  passwdEntries,
  systemAccountDatabaseHost,
} from "./account-database.ts";

export type PrivateGroupHost = AccountDatabaseHost;

export const PRIVATE_GROUP_STATES = ["private", "shared", "unproven"] as const;
export type PrivateGroupState = (typeof PRIVATE_GROUP_STATES)[number];

const validId = (id: number): boolean => Number.isSafeInteger(id) && id >= 0 && id < 0xffffffff;

/** Every group entry for `gid`; duplicates count, because `initgroups` scans them all. */
const groupEntries = (text: string, gid: number): Array<{ name: string; members: string[] }> =>
  text.split("\n").flatMap((line) => {
    const fields = line.split(":");
    const [name, , groupGid, members] = fields;
    if (fields.length < 4 || name === undefined || name.length === 0 || groupGid !== String(gid)) return [];
    return [{ name, members: members === undefined || members.length === 0 ? [] : members.split(",") }];
  });

const CACHE_TTL_MS = 60_000;
/** One deadline bounds a cold account-database proof across its keyed lookup and listings. */
const PROOF_TIMEOUT_MS = 2_000;
/** Time reserved for each uncached full listing while the keyed lookup may still need to run. */
const LISTING_RESERVED_TIMEOUT_MS = 500;

interface ProofBudget {
  remainingMs: number;
  readonly deadline: number;
}

interface CachedText {
  readonly text: string | undefined;
  readonly at: number;
}

interface ProofEvidence {
  oldestAt: number | undefined;
}

const noteEvidence = (evidence: ProofEvidence, at: number): void => {
  evidence.oldestAt = evidence.oldestAt === undefined || at < evidence.oldestAt ? at : evidence.oldestAt;
};

interface ProofResult {
  readonly state: PrivateGroupState;
  readonly at: number;
}

const cache = new WeakMap<PrivateGroupHost, Map<string, { state: PrivateGroupState; at: number }>>();
const listings = new WeakMap<PrivateGroupHost, Map<string, CachedText>>();
const keyedLookups = new WeakMap<PrivateGroupHost, Map<string, CachedText>>();

const cachedText = (
  store: WeakMap<PrivateGroupHost, Map<string, CachedText>>,
  host: PrivateGroupHost,
  key: string,
): { readonly map: Map<string, CachedText>; readonly entry: CachedText | undefined } => {
  let map = store.get(host);
  if (map === undefined) {
    map = new Map();
    store.set(host, map);
  }
  const entry = map.get(key);
  return {
    map,
    entry: entry !== undefined && Date.now() - entry.at < CACHE_TTL_MS ? entry : undefined,
  };
};

const cachedListing = (host: PrivateGroupHost, getent: string, database: "passwd" | "group"): boolean =>
  cachedText(listings, host, `${getent}:${database}`).entry !== undefined;

const runBounded = (
  store: WeakMap<PrivateGroupHost, Map<string, CachedText>>,
  host: PrivateGroupHost,
  key: string,
  argv: readonly [string, ...string[]],
  timeoutLimit: number,
  budget: ProofBudget,
  evidence: ProofEvidence,
): string | undefined => {
  const { map, entry } = cachedText(store, host, key);
  if (entry !== undefined) {
    noteEvidence(evidence, entry.at);
    return entry.text;
  }
  const remainingWall = budget.deadline - Date.now();
  const timeoutMs = Math.min(timeoutLimit, budget.remainingMs, Math.max(0, remainingWall));
  let text: string | undefined;
  if (timeoutMs > 0) {
    const startedAt = performance.now();
    text = host.run(argv, timeoutMs);
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    budget.remainingMs = Math.max(0, budget.remainingMs - elapsedMs);
  }
  const at = Date.now();
  map.set(key, { text, at });
  noteEvidence(evidence, at);
  return text;
};

const listing = (
  host: PrivateGroupHost,
  getent: string,
  database: "passwd" | "group",
  budget: ProofBudget,
  pending: number,
  evidence: ProofEvidence,
): string | undefined => {
  const limit = pending > 0 ? Math.floor(budget.remainingMs / pending) : 0;
  return runBounded(listings, host, `${getent}:${database}`, [getent, database], limit, budget, evidence);
};

const provePrivateGroupWithEvidence = (uid: number, gid: number, host: PrivateGroupHost): ProofResult => {
  if (!validId(uid) || !validId(gid)) return { state: "unproven", at: Date.now() };
  const deadline = Date.now() + PROOF_TIMEOUT_MS;
  const budget: ProofBudget = { remainingMs: PROOF_TIMEOUT_MS, deadline };
  const evidence: ProofEvidence = { oldestAt: undefined };
  const unproven = (): ProofResult => ({ state: "unproven", at: Date.now() });
  const settled = (state: PrivateGroupState): ProofResult => ({
    state,
    at: state === "private" ? (evidence.oldestAt ?? Date.now()) : Date.now(),
  });
  const getent = getentPath(host);
  let userText: string | undefined;
  if (getent === undefined) {
    userText = host.readPasswd();
    noteEvidence(evidence, Date.now());
  } else {
    const pendingListings =
      (cachedListing(host, getent, "group") ? 0 : 1) + (cachedListing(host, getent, "passwd") ? 0 : 1);
    const keyedLimit = Math.max(0, budget.remainingMs - pendingListings * LISTING_RESERVED_TIMEOUT_MS);
    userText = runBounded(
      keyedLookups,
      host,
      `${getent}:passwd:${uid}`,
      [getent, "passwd", String(uid)],
      keyedLimit,
      budget,
      evidence,
    );
  }
  // A failed keyed lookup leaves the account identity unproven; never spend listing time on it.
  if (userText === undefined) return unproven();
  const owner = passwdEntries(userText).find((entry) => entry.uid === uid);
  if (owner === undefined) return unproven();
  // Full listings, not single lookups: a `getent group <gid>` record hides duplicate-gid
  // entries that `initgroups` honors, and the passwd listing vetoes another primary claimant
  // and another account with the owner's name, neither of which a single lookup can see.
  // Each is enumerated at most once per host and shares the proof deadline.
  let groupText: string | undefined;
  if (getent === undefined) {
    groupText = host.readGroup();
    noteEvidence(evidence, Date.now());
  } else {
    const pending =
      (cachedListing(host, getent, "group") ? 0 : 1) + (cachedListing(host, getent, "passwd") ? 0 : 1);
    groupText = listing(host, getent, "group", budget, pending, evidence);
  }
  if (groupText === undefined) return unproven();
  const passwd =
    getent === undefined
      ? userText
      : listing(host, getent, "passwd", budget, cachedListing(host, getent, "passwd") ? 0 : 1, evidence);
  if (passwd === undefined) return unproven();
  const entries = passwdEntries(passwd);
  // A listing that does not contain the owner is partial (sssd without enumeration exits 0
  // with only local accounts), so its silence about peers proves nothing.
  if (!entries.some((entry) => entry.uid === uid && entry.name === owner.name && entry.gid === owner.gid))
    return unproven();
  if (owner.gid !== gid) return settled("shared");
  const groups = groupEntries(groupText, gid);
  if (groups.length === 0) return unproven();
  if (groups.some((group) => group.name !== owner.name)) return settled("shared");
  if (groups.some((group) => group.members.some((member) => member !== owner.name))) return settled("shared");
  return settled(
    entries.every(
      (entry) =>
        (entry.gid !== gid || entry.uid === uid) &&
        (entry.uid !== uid || entry.name === owner.name) &&
        (entry.name !== owner.name || entry.uid === uid),
    )
      ? "private"
      : "shared",
  );
};

/** The tri-state proof that `gid` is (or is not) `uid`'s user-private group, cached per host. */
export const privateGroupState = (
  uid: number,
  gid: number,
  host: PrivateGroupHost = systemAccountDatabaseHost,
): PrivateGroupState => {
  let answers = cache.get(host);
  if (answers === undefined) {
    answers = new Map();
    cache.set(host, answers);
  }
  const key = `${uid}:${gid}`;
  const cached = answers.get(key);
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.state;
  const proof = provePrivateGroupWithEvidence(uid, gid, host);
  answers.set(key, { state: proof.state, at: proof.at });
  return proof.state;
};

/** Whether `gid` is `uid`'s user-private group, so its write bit reaches only that user. */
export const groupIsPrivateTo = (
  uid: number,
  gid: number,
  host: PrivateGroupHost = systemAccountDatabaseHost,
): boolean => privateGroupState(uid, gid, host) === "private";
