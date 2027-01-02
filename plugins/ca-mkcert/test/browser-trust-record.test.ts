import { expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { AbsolutePath } from "@lando/sdk/schema";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { openBrowserTrust, sameBrowserTrustKey } from "../src/browser-trust-record.ts";
import { browserTrustState } from "./support/browser-trust-state.ts";

const base = {
  directory: AbsolutePath.make("/tmp/browser-trust-test/nssdb"),
  root: new X509Certificate(TEST_CERTIFICATES.rootA).toString(),
};
const saltSha256 = "b".repeat(64);
const addedAt = "2026-01-01T00:00:00.000Z";

test("a version-1 receipt without a readable salt still suppresses refresh for its directory and root", async () => {
  const memory = makeTestStateStore();
  const bucket = await Effect.runPromise(openBrowserTrust(browserTrustState(base.directory, memory.service)));
  await Effect.runPromise(
    memory.writeRaw(bucket.path, JSON.stringify({ version: 1, data: { additions: [{ ...base, addedAt }] } })),
  );

  const record = await Effect.runPromise(bucket.get);

  expect(record?.additions.some((entry) => sameBrowserTrustKey(entry, { ...base, saltSha256 }))).toBe(true);
});

test.each([
  { name: "the same salt", nextSalt: saltSha256, matches: true },
  { name: "a new salt", nextSalt: "c".repeat(64), matches: false },
  { name: "an unavailable salt", matches: true },
])("a recorded addition with $name follows the database's logical identity", (row) => {
  const key = row.nextSalt === undefined ? base : { ...base, saltSha256: row.nextSalt };
  expect(sameBrowserTrustKey({ ...base, saltSha256 }, key)).toBe(row.matches);
});
