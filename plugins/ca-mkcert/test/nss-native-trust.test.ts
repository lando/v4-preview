import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";
import { readBrowserSqlite } from "../src/browser-sqlite.ts";
import { browserTrustClock } from "../src/nss-changes.ts";
import { inventoryNssDatabases } from "../src/nss-databases.ts";
import { makeNssTrust } from "../src/nss-trust.ts";
import { browserTrustState } from "./support/browser-trust-state.ts";
import { type NssEntry, makeFakeCertutil, writeNssFixture } from "./support/fake-certutil.ts";

const { rootA } = TEST_CERTIFICATES;
let home: string;
let dir: string;
let bin: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lando-nss-native-"));
  dir = join(home, ".pki", "nssdb");
  bin = join(home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, process.platform === "win32" ? "certutil.cmd" : "certutil"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  await writeFile(join(home, "rootCA.pem"), rootA);
});
afterEach(() => rm(home, { recursive: true, force: true }));

const fixture = (entries: readonly NssEntry[], options?: Parameters<typeof makeFakeCertutil>[1]) => {
  const fake = makeFakeCertutil({ [dir]: entries }, options);
  return {
    fake,
    trust: makeNssTrust({
      processRunner: fake.service,
      stateStore: browserTrustState(home),
      env: { HOME: home, PATH: bin },
      platform: "linux",
    }),
  };
};

test("a certutil child that never settles returns a failed refresh row", async () => {
  const { trust } = fixture([], { exitAfterAdd: "hang" });
  const run = Effect.gen(function* () {
    const deadlineMs = (yield* browserTrustClock) + 5_000;
    return yield* trust.refresh({ caroot: home, root: rootA, deadlineMs });
  });
  expect(await Effect.runPromise(run.pipe(Effect.timeout("4 seconds")))).toMatchObject([
    { changed: false, reason: "install-failed", location: dir },
  ]);
});

test("refresh records a verified install even when the writer times out after committing", async () => {
  const { trust, fake } = fixture([], { exitAfterAdd: "timeout" });
  const refresh = Effect.gen(function* () {
    const deadlineMs = (yield* browserTrustClock) + 5_000;
    return yield* trust.refresh({ caroot: home, root: rootA, deadlineMs });
  });
  expect(await Effect.runPromise(refresh)).toMatchObject([{ changed: true, state: "trusted" }]);
  writeNssFixture(dir);

  expect(await Effect.runPromise(refresh)).toEqual([]);
  expect(fake.calls()).toHaveLength(1);
});

const entry = (trust: string, trustRecord: "nss" | "pkcs11", unsigned = false): NssEntry => ({
  nickname: "My CA",
  pem: rootA,
  trust,
  trustRecord,
  unsigned,
});

test.each([
  {
    name: "both trusted",
    entries: [entry("C,,", "nss"), entry("C,,", "pkcs11")],
    state: "trusted",
    reason: undefined,
    changed: false,
  },
  {
    name: "legacy distrust",
    entries: [entry("p,,", "nss"), entry("C,,", "pkcs11")],
    state: "untrusted",
    reason: "not-trusted-for-tls",
    changed: false,
  },
  {
    name: "legacy no opinion but modern trusted",
    entries: [entry(",C,", "nss"), entry("C,,", "pkcs11")],
    state: "unknown",
    reason: "older-browsers",
    changed: true,
  },
  {
    name: "modern distrust",
    entries: [entry("C,,", "nss"), entry("p,,", "pkcs11")],
    state: "untrusted",
    reason: "not-trusted-for-tls",
    changed: false,
  },
  {
    name: "modern no opinion",
    entries: [entry("C,,", "nss"), entry(",C,", "pkcs11")],
    state: "untrusted",
    reason: "not-trusted-for-tls",
    changed: false,
  },
  {
    name: "legacy unsigned",
    entries: [entry("C,,", "nss", true)],
    state: "untrusted",
    reason: "missing-trust-signature",
    changed: true,
  },
  {
    name: "legacy unsigned but modern trusted",
    entries: [entry("C,,", "nss", true), entry("C,,", "pkcs11")],
    state: "unknown",
    reason: "older-browsers",
    changed: true,
  },
  {
    name: "modern unsigned",
    entries: [entry("C,,", "pkcs11", true)],
    state: "untrusted",
    reason: "not-trusted-for-tls",
    changed: false,
  },
])(
  "$name produces the correct doctor status and repair decision",
  async ({ entries, state, reason, changed }) => {
    const { trust } = fixture(entries);

    const before = await Effect.runPromise(trust.inspect(rootA));
    expect(before.map(({ status }) => [status.state, status.reason])).toEqual([[state, reason]]);

    const after = await Effect.runPromise(trust.install(home, rootA, before));
    expect(after.map((row) => [row.status.state, row.changed])).toEqual([
      [changed ? "trusted" : state, changed],
    ]);
  },
);

const HOSTILE = [
  "CREATE VIEW nssPublic AS SELECT * FROM original",
  "CREATE VIRTUAL TABLE nssPublic USING fts5(id, a0, a3, a11, a81, a82, a101, ace536358, ace5363b4)",
  "CREATE TABLE nssPublic AS SELECT * FROM original",
] as const;

test.each(HOSTILE)("setup refuses a non-plain certificate table: %s", async (schema) => {
  const { trust, fake } = fixture([]);
  using cert = new Database(join(dir, "cert9.db"));
  cert.run("ALTER TABLE nssPublic RENAME TO original");
  cert.run(schema);
  if (schema === HOSTILE[2]) cert.run("ALTER TABLE nssPublic ADD COLUMN extra AS (id + 1)");

  const rows = await Effect.runPromise(trust.inspect(rootA));
  const after = await Effect.runPromise(trust.install(home, rootA, rows));
  expect(after.map(({ status }) => [status.state, status.reason])).toEqual([
    ["unknown", "inspection-failed"],
  ]);
  expect(fake.calls()).toEqual([]);
});

test("a locked NSS database stays unknown and is not written", async () => {
  const { trust, fake } = fixture([]);
  using writer = new Database(join(dir, "cert9.db"));
  writer.run("BEGIN EXCLUSIVE");

  const rows = await Effect.runPromise(trust.inspect(rootA));
  const after = await Effect.runPromise(trust.install(home, rootA, rows));
  expect(after.map(({ status }) => status)).toEqual([
    expect.objectContaining({
      state: "unknown",
      reason: "inspection-failed",
      detail: expect.stringContaining("locked"),
    }),
  ]);
  expect(fake.calls()).toEqual([]);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a WAL-mode database with no WAL remains readable in a read-only directory",
  async () => {
    const { trust } = fixture([entry("C,,", "nss")]);
    const file = join(dir, "cert9.db");
    {
      using db = new Database(file);
      db.run("PRAGMA journal_mode=WAL");
    }
    await chmod(file, 0o444);
    await chmod(dir, 0o555);
    try {
      const rows = await Effect.runPromise(trust.inspect(rootA));
      expect(rows.map(({ status }) => status.state)).toEqual(["trusted"]);
    } finally {
      await chmod(dir, 0o755);
    }
  },
);

test("an unknown modern hash mechanism does not authorize a repair", async () => {
  const { trust } = fixture([entry("C,,", "pkcs11")]);
  using cert = new Database(join(dir, "cert9.db"));
  cert.run("UPDATE nssPublic SET a8c = x'00000220' WHERE a0 = x'0000000b'");

  const rows = await Effect.runPromise(trust.inspect(rootA));
  expect(rows.map(({ status }) => [status.state, status.reason])).toEqual([["unknown", "inspection-failed"]]);
});

test.each([
  ["nss", "ace536358", "ce534355"],
  ["pkcs11", "a62c", "00000000"],
] as const)(
  "the %s trust-unknown value leaves the CA present without TLS trust",
  async (format, column, value) => {
    const { trust } = fixture([entry(",C,", format)]);
    using cert = new Database(join(dir, "cert9.db"));
    cert.run(`UPDATE nssPublic SET ${column} = ? WHERE ${column} IS NOT NULL`, [Buffer.from(value, "hex")]);

    const rows = await Effect.runPromise(trust.inspect(rootA));
    expect(rows.map(({ status }) => [status.state, status.reason])).toEqual([
      ["untrusted", "not-trusted-for-tls"],
    ]);
  },
);

test("reading a closed WAL database creates no sidecars, even during the read", async () => {
  fixture([entry("C,,", "nss")]);
  const file = join(dir, "cert9.db");
  {
    using db = new Database(file);
    db.run("PRAGMA journal_mode=WAL");
  }
  const before = (await readdir(dir)).sort();
  expect(before).toEqual(["cert9.db", "key4.db"]);
  readBrowserSqlite(file, (db) => {
    db.query("SELECT id FROM nssPublic").all();
    expect(readdirSync(dir).sort()).toEqual(before);
  });
  expect((await readdir(dir)).sort()).toEqual(before);
});

test("setup rolls back only the certificate left by a failed primary-password write", async () => {
  const { trust } = fixture([], { addError: "SEC_ERROR_TOKEN_NOT_LOGGED_IN" });

  const before = await Effect.runPromise(trust.inspect(rootA));
  const after = await Effect.runPromise(trust.install(home, rootA, before));
  expect(after[0]?.status).toMatchObject({
    reason: "install-failed",
    detail: expect.stringContaining("primary password"),
    remediation: expect.stringContaining(join(home, "rootCA.pem")),
  });
  const second = await Effect.runPromise(trust.inspect(rootA));
  expect(second[0]?.status.reason).toBe("missing");
});

test("a failed repair retains the certificate that predated the write", async () => {
  const { trust } = fixture([{ ...entry("C,,", "nss", true), nickname: "mkcert development CA 4096" }], {
    addError: "SEC_ERROR_TOKEN_NOT_LOGGED_IN",
  });
  const before = await Effect.runPromise(trust.inspect(rootA));
  const after = await Effect.runPromise(trust.install(home, rootA, before));
  expect(after[0]?.status.reason).toBe("install-failed");
  const second = await Effect.runPromise(trust.inspect(rootA));
  expect(second[0]?.status.reason).toBe("not-trusted-for-tls");
});

test("Firefox ignores a Profile Groups view that names a profile", async () => {
  const root = join(home, ".mozilla", "firefox");
  const profile = join(root, "hidden.default");
  const groups = join(root, "Profile Groups");
  await mkdir(groups, { recursive: true });
  await mkdir(profile);
  await writeFile(join(profile, "cert9.db"), "");
  await writeFile(join(root, "profiles.ini"), "[Profile0]\nName=default\nStoreID=g1\n");
  using group = new Database(join(groups, "g1.sqlite"));
  group.run("CREATE VIEW Profiles AS SELECT 'hidden.default' AS path, 'Hidden' AS name");

  const databases = await inventoryNssDatabases({ HOME: home }, "linux");
  expect(databases.find(({ dir }) => dir === profile)?.inUse).toBe(false);
});
