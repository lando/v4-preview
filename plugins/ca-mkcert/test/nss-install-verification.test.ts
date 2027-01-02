import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, renameSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect } from "effect";
import { openBrowserTrust } from "../src/browser-trust-record.ts";
import { browserTrustDeadline } from "../src/nss-changes.ts";
import { inventoryNssDatabases } from "../src/nss-databases.ts";
import { inspectNssStore } from "../src/nss-store.ts";
import { makeNssTrust } from "../src/nss-trust.ts";
import { browserTrustState } from "./support/browser-trust-state.ts";
import { makeFakeCertutil, writeNssFixture } from "./support/fake-certutil.ts";

const { rootA } = TEST_CERTIFICATES;
let home: string;
let dir: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lando-nss-verify-"));
  dir = join(home, ".pki", "nssdb");
  await writeFile(join(home, process.platform === "win32" ? "certutil.cmd" : "certutil"), "#!/bin/sh\n", {
    mode: 0o755,
  });
});
afterEach(() => rm(home, { recursive: true, force: true }));

const fixture = (options: Parameters<typeof makeFakeCertutil>[1]) => {
  const fake = makeFakeCertutil({ [dir]: [] }, options);
  const state = browserTrustState(home);
  const trust = makeNssTrust({
    processRunner: fake.service,
    stateStore: state,
    env: { HOME: home, PATH: home },
    platform: "linux",
  });
  return {
    trust,
    fake,
    receipt: () => Effect.runPromise(openBrowserTrust(state).pipe(Effect.flatMap((bucket) => bucket.get))),
  };
};

const refreshWithin = (trust: ReturnType<typeof makeNssTrust>) =>
  Effect.gen(function* () {
    const deadlineMs = yield* browserTrustDeadline;
    return yield* trust.refresh({ caroot: home, root: rootA, deadlineMs });
  });

test("a certutil child that never settles returns a failed refresh row", async () => {
  const { trust } = fixture({ exitAfterAdd: "hang" });
  expect(await Effect.runPromise(refreshWithin(trust).pipe(Effect.timeout("4 seconds")))).toMatchObject([
    { changed: false, reason: "install-failed", location: dir },
  ]);
});

test("refresh records a verified install even when the writer times out after committing", async () => {
  const { trust, fake } = fixture({ exitAfterAdd: "timeout" });
  expect(await Effect.runPromise(refreshWithin(trust))).toMatchObject([{ changed: true, state: "trusted" }]);
  fake.replaceEntries(dir);

  expect(await Effect.runPromise(refreshWithin(trust))).toEqual([]);
  expect(fake.calls()).toHaveLength(1);
});

const salt = Buffer.alloc(20, 0x2a);
test.each([
  { format: "valid", value: salt, digest: createHash("sha256").update(salt).digest("hex") },
  { format: "malformed", value: "not a blob", digest: undefined },
])("an absent CA is still readable with $format salt metadata", async ({ value, digest }) => {
  writeNssFixture(dir);
  const database = (await inventoryNssDatabases({ HOME: home }, "linux")).find((db) => db.dir === dir);
  if (database === undefined) throw new Error("Missing fixture database");
  using key = new Database(join(dir, "key4.db"));
  key.run("UPDATE metaData SET item1 = ?, item2 = x'05' WHERE id = 'password'", [value]);

  const store = inspectNssStore(database, rootA);

  expect(store.kind).toBe("absent");
  expect(store.kind === "absent" ? store.identity.saltSha256 : undefined).toBe(digest);
});

test("setup does not claim a successful import when the certificate database file is replaced", async () => {
  const { trust, receipt } = fixture({
    afterAdd: (dir) => {
      const cert = join(dir, "cert9.db");
      copyFileSync(cert, `${cert}.new`);
      renameSync(`${cert}.new`, cert);
    },
  });
  const before = await Effect.runPromise(trust.inspect(rootA));

  const after = await Effect.runPromise(trust.install(home, rootA, before));

  expect(after).toMatchObject([{ changed: false, status: { reason: "database-replaced" } }]);
  expect((await receipt())?.additions ?? []).toEqual([]);
});

test("a failed writer does not claim independently present trust under a different nickname", async () => {
  const { trust, receipt } = fixture({
    exitAfterAdd: "timeout",
    afterAdd: (dir) => {
      using cert = new Database(join(dir, "cert9.db"));
      cert.run("UPDATE nssPublic SET a3 = ? WHERE a0 = x'00000001'", [Buffer.from("User's CA")]);
    },
  });
  const before = await Effect.runPromise(trust.inspect(rootA));

  const after = await Effect.runPromise(trust.install(home, rootA, before));

  expect(after).toMatchObject([{ changed: false, status: { state: "trusted" } }]);
  expect((await receipt())?.additions ?? []).toEqual([]);
});

test("an import records the salt NSS initializes on first write", async () => {
  const { trust, receipt } = fixture({});
  {
    using key = new Database(join(dir, "key4.db"));
    key.run("DELETE FROM metaData WHERE id = 'password'");
  }

  expect(await Effect.runPromise(refreshWithin(trust))).toMatchObject([{ changed: true }]);
  using key = new Database(join(dir, "key4.db"), { readonly: true });
  const salt = key.query<{ item1: Uint8Array }, []>("SELECT item1 FROM metaData WHERE id = 'password'").get();
  if (salt === null) throw new Error("The writer did not create the salt");
  expect((await receipt())?.additions[0]?.saltSha256).toBe(
    createHash("sha256").update(salt.item1).digest("hex"),
  );
});
