import { expect, test } from "bun:test";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import type { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  TEMPLATE_CONSENTS_VERSION,
  type TemplateConsentEvidence,
  TemplateConsents,
  grantTemplateConsent,
  listTemplateConsents,
  revokeAllTemplateConsents,
  revokeTemplateConsent,
  templateConsentId,
  templateConsentMatches,
} from "../../src/templates/consent-receipts";

const evidence: TemplateConsentEvidence = {
  kind: "files-only-source",
  provenance: "git",
  locator: "https://example.test/demo",
  revision: "1".repeat(40),
  runnableDigest: "b".repeat(64),
  sourceFilesDigest: "c".repeat(64),
  mode: "new",
};

test("keeps the v2 receipt ID derivation", () => {
  expect(templateConsentId(evidence)).toBe(
    "402f9e72339364734760b045f272858e38ccbd18ddd1664a1960ae2509168a95",
  );
});

test("durably records, updates, and revokes the exact admitted source evidence", async () => {
  const store = makeTestStateStore();
  const id = templateConsentId(evidence);
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(Effect.provide(effect, store.layer));

  expect(
    await Promise.all([run(grantTemplateConsent(evidence)), run(grantTemplateConsent(evidence))]),
  ).toEqual(expect.arrayContaining([true, false]));
  const receipts = await run(listTemplateConsents());
  expect(receipts).toEqual([{ id, ...evidence }]);
  const [stored] = receipts;
  if (stored === undefined) throw new Error("Expected a stored receipt");
  expect(templateConsentMatches(stored, evidence)).toBe(true);
  for (const changed of [
    { ...evidence, provenance: "index" as const },
    { ...evidence, locator: "https://example.test/demo#starter" },
    { ...evidence, revision: "2".repeat(40) },
    { ...evidence, runnableDigest: "d".repeat(64) },
    { ...evidence, sourceFilesDigest: "e".repeat(64) },
  ] satisfies readonly TemplateConsentEvidence[]) {
    expect(templateConsentMatches(stored, changed)).toBe(false);
  }

  // Re-granting repairs a stored entry whose metadata or digest drifted for the same receipt ID.
  await run(
    Effect.gen(function* () {
      const bucket = yield* store.service.open({
        root: "userConf",
        key: "template-consents.json",
        schema: TemplateConsents,
        version: TEMPLATE_CONSENTS_VERSION,
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
        onVersionMismatch: "discard",
      });
      yield* bucket.set([
        {
          id,
          ...evidence,
          sourceFilesDigest: "0".repeat(64),
        },
      ]);
    }),
  );
  const drifted = await run(listTemplateConsents());
  const [driftedReceipt] = drifted;
  if (driftedReceipt === undefined) throw new Error("Expected a drifted receipt");
  expect(templateConsentMatches(driftedReceipt, evidence)).toBe(false);
  expect(await run(grantTemplateConsent(evidence))).toBe(true);
  expect(await run(grantTemplateConsent(evidence))).toBe(false);
  expect(await run(listTemplateConsents())).toEqual(receipts);

  expect(await run(revokeTemplateConsent(id))).toEqual({ status: "revoked", id, receipts: [] });
  expect(await run(revokeTemplateConsent(id))).toEqual({ status: "not-found", receipts: [] });
  expect(await run(listTemplateConsents())).toEqual([]);
  expect(store.snapshot().has("userConf:template-consents.json")).toBe(false);
});

test("supports unambiguous prefix revocation, rejects ambiguous prefixes, and revokes all receipts", async () => {
  const store = makeTestStateStore();
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(Effect.provide(effect, store.layer));
  const sharedPrefix = "deadbeef";
  const first = {
    id: `${sharedPrefix}${"1".repeat(56)}`,
    ...evidence,
    locator: "https://example.test/one",
  };
  const second = {
    id: `${sharedPrefix}${"2".repeat(56)}`,
    ...evidence,
    locator: "https://example.test/two",
  };
  await run(
    Effect.gen(function* () {
      const bucket = yield* store.service.open({
        root: "userConf",
        key: "template-consents.json",
        schema: TemplateConsents,
        version: TEMPLATE_CONSENTS_VERSION,
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
        onVersionMismatch: "discard",
      });
      yield* bucket.set([first, second]);
    }),
  );

  // Ambiguous prefix leaves the store untouched and returns both matching IDs.
  expect(await run(revokeTemplateConsent(sharedPrefix))).toEqual({
    status: "ambiguous",
    matches: [first.id, second.id],
  });
  expect(await run(listTemplateConsents())).toEqual([first, second]);

  // A unique prefix revokes only the matching receipt.
  expect(await run(revokeTemplateConsent(`${sharedPrefix}1`))).toEqual({
    status: "revoked",
    id: first.id,
    receipts: [second],
  });
  expect(await run(revokeTemplateConsent(`${sharedPrefix}1`))).toEqual({
    status: "not-found",
    receipts: [second],
  });

  // Bulk revoke removes remaining receipts and deletes the backing file.
  expect(await run(revokeAllTemplateConsents())).toEqual({
    revoked: true,
    revokedCount: 1,
    receipts: [],
  });
  expect(store.snapshot().has("userConf:template-consents.json")).toBe(false);
  expect(await run(revokeAllTemplateConsents())).toEqual({
    revoked: false,
    revokedCount: 0,
    receipts: [],
  });
});

test("discards a v1 receipt file without modifying it until the next grant rewrites v2", async () => {
  const store = makeTestStateStore();
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(Effect.provide(effect, store.layer));
  const bucketPath = await run(
    store.service
      .open({
        root: "userConf",
        key: "template-consents.json",
        schema: TemplateConsents,
        version: 1,
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
      })
      .pipe(Effect.map(({ path }) => path)),
  );
  const legacy = JSON.stringify({
    version: 1,
    data: [
      {
        id: "a".repeat(64),
        locator: "https://example.test/demo",
        revision: "1".repeat(40),
        destination: "/demo",
        runnableDigest: "b".repeat(64),
      },
    ],
  });
  await run(store.writeRaw(bucketPath, legacy));

  expect(await run(listTemplateConsents())).toEqual([]);
  expect(await run(revokeTemplateConsent("a".repeat(64)))).toEqual({
    status: "not-found",
    receipts: [],
  });
  expect(await run(revokeAllTemplateConsents())).toEqual({
    revoked: false,
    revokedCount: 0,
    receipts: [],
  });
  expect(new TextDecoder().decode((await run(store.readRaw(bucketPath))) ?? new Uint8Array())).toBe(legacy);

  expect(await run(grantTemplateConsent(evidence))).toBe(true);
  expect(await run(listTemplateConsents())).toEqual([{ id: templateConsentId(evidence), ...evidence }]);
  const rewritten = await run(store.readRaw(bucketPath));
  expect(rewritten).not.toBeNull();
  expect(JSON.parse(new TextDecoder().decode(rewritten ?? new Uint8Array()))).toMatchObject({
    version: 2,
  });
});

test("fails closed on a corrupt v2 file or a newer store version", async () => {
  const store = makeTestStateStore();
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(Effect.provide(effect, store.layer));
  const bucketPath = await run(
    store.service
      .open({
        root: "userConf",
        key: "template-consents.json",
        schema: TemplateConsents,
        version: TEMPLATE_CONSENTS_VERSION,
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
        onVersionMismatch: "discard",
      })
      .pipe(Effect.map(({ path }) => path)),
  );
  for (const [payload, reason] of [
    [JSON.stringify({ version: 2, data: { corrupt: true } }), "decode"],
    [JSON.stringify({ version: 3, data: [] }), "newer-version"],
  ] as const) {
    await run(store.writeRaw(bucketPath, payload));
    const listed = await run(Effect.result(listTemplateConsents()));
    expect(listed).toMatchObject({ _tag: "Failure", failure: { _tag: "StateStoreError", reason } });
    const granted = await run(Effect.result(grantTemplateConsent(evidence)));
    expect(granted).toMatchObject({ _tag: "Failure", failure: { _tag: "StateStoreError", reason } });
    expect(new TextDecoder().decode((await run(store.readRaw(bucketPath))) ?? new Uint8Array())).toBe(
      payload,
    );
  }
});
