import { expect, test } from "bun:test";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { decideTemplateConsent, templateRunnableDigest } from "../../src/templates/consent-policy";
import {
  TEMPLATE_CONSENTS_VERSION,
  TemplateConsents,
  grantTemplateConsent,
  listTemplateConsents,
  revokeAllTemplateConsents,
  revokeTemplateConsent,
  templateConsentId,
  templateConsentMatches,
} from "../../src/templates/consent-receipts";

test("durably records, updates, and revokes only the exact approved plan", async () => {
  const store = makeTestStateStore();
  const plan = {
    source: {
      provenance: ["remote"],
      locator: "https://example.test/demo",
      revision: "1".repeat(40),
      runnableDigest: templateRunnableDigest({ id: "demo", version: "1.0.0" }),
    },
    target: { canonicalDestination: "/demo", mode: "new", occupancy: "missing-or-empty" },
    actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
    authority: { kind: "resolved", fingerprint: "first-plan" },
  } as const;
  const accepted = decideTemplateConsent(plan, { request: { kind: "trust" } });
  if (accepted.kind !== "allow" || !("grant" in accepted)) throw new Error("Expected trust grant");
  const id = templateConsentId(accepted.grant);
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(Effect.provide(effect, store.layer));

  expect(
    await Promise.all([run(grantTemplateConsent(accepted.grant)), run(grantTemplateConsent(accepted.grant))]),
  ).toEqual(expect.arrayContaining([true, false]));
  const receipts = await run(listTemplateConsents());
  expect(receipts).toEqual([
    {
      id,
      locator: plan.source.locator,
      revision: plan.source.revision,
      destination: plan.target.canonicalDestination,
      runnableDigest: plan.source.runnableDigest,
    },
  ]);
  const hasFilesOnlyReceipt = (binding: typeof accepted.grant) =>
    receipts.some((receipt) => templateConsentMatches(receipt, binding));
  expect(decideTemplateConsent(plan, { hasFilesOnlyReceipt })).toMatchObject({
    kind: "allow",
    via: "stored",
  });
  expect(
    decideTemplateConsent(
      { ...plan, source: { ...plan.source, revision: "2".repeat(40) } },
      { hasFilesOnlyReceipt },
    ),
  ).toMatchObject({ kind: "deny" });
  expect(
    decideTemplateConsent(
      { ...plan, source: { ...plan.source, runnableDigest: "b".repeat(64) } },
      { hasFilesOnlyReceipt },
    ),
  ).toMatchObject({ kind: "deny" });
  expect(
    decideTemplateConsent(
      { ...plan, authority: { kind: "resolved", fingerprint: "changed" } },
      { hasFilesOnlyReceipt },
    ),
  ).toMatchObject({ kind: "deny" });
  const { revision: _revision, ...legacySource } = accepted.grant.source;
  const legacyId = sha256Hex(canonicalJson({ ...accepted.grant, source: legacySource }));
  expect(
    decideTemplateConsent(plan, {
      hasFilesOnlyReceipt: (binding) => templateConsentId(binding) === legacyId,
    }),
  ).toMatchObject({ kind: "deny" });
  expect(
    decideTemplateConsent(
      { ...plan, target: { ...plan.target, canonicalDestination: "/other" } },
      { hasFilesOnlyReceipt },
    ),
  ).toMatchObject({ kind: "deny" });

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
      });
      yield* bucket.set([
        {
          id,
          locator: plan.source.locator,
          revision: plan.source.revision,
          destination: plan.target.canonicalDestination,
          runnableDigest: "0".repeat(64),
        },
      ]);
    }),
  );
  const drifted = await run(listTemplateConsents());
  expect(
    decideTemplateConsent(plan, {
      hasFilesOnlyReceipt: (binding) => drifted.some((receipt) => templateConsentMatches(receipt, binding)),
    }),
  ).toMatchObject({ kind: "deny" });
  expect(await run(grantTemplateConsent(accepted.grant))).toBe(true);
  expect(await run(grantTemplateConsent(accepted.grant))).toBe(false);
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
    locator: "https://example.test/one",
    revision: "1".repeat(40),
    destination: "/one",
    runnableDigest: "a".repeat(64),
  };
  const second = {
    id: `${sharedPrefix}${"2".repeat(56)}`,
    locator: "https://example.test/two",
    revision: "2".repeat(40),
    destination: "/two",
    runnableDigest: "b".repeat(64),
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
