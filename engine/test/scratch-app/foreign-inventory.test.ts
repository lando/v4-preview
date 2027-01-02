import { expect, test } from "bun:test";
import { ProviderId } from "@lando/sdk/schema";
import { ScratchAppService } from "@lando/sdk/services";
import { Effect } from "effect";
import { runDestroy, seedScratchPlan, withDestroyFixture } from "./destroy-fixture.ts";

const runGc = (fixture: Parameters<typeof runDestroy>[0], prune = true) =>
  Effect.runPromise(
    Effect.flatMap(ScratchAppService, (scratch) => scratch.gc({ prune })).pipe(Effect.provide(fixture.layer)),
  );

const forgotWarnings = (events: ReadonlyArray<{ readonly _tag: string }>) =>
  events.filter(
    (event) =>
      event._tag === "message.warn" &&
      "body" in event &&
      String(event.body).includes("Forgot Lando's records"),
  );

test.each([false, true])(
  "scratch:gc reports reaped only when the volume's owning adapter can remove it (%s)",
  async (ownerUnavailable) => {
    await withDestroyFixture(
      {
        ownershipOnly: true,
        lookalikeInventory: "orphan",
        compatibilityAlias: {
          volumeSelector: "podman",
          ...(ownerUnavailable ? { ownerUnavailable: true } : {}),
        },
      },
      async (f) => {
        const report = await runGc(f);
        const next = await runGc(f, false);

        expect(report.errors).toEqual([]);
        expect(report.reaped).toEqual(ownerUnavailable ? [] : [f.id]);
        expect(report.skipped ?? []).toEqual(
          ownerUnavailable
            ? [expect.objectContaining({ appId: f.id, kind: "volume", resource: "data" })]
            : [],
        );
        expect(f.survivingVolumes.has(f.currentEngine.fingerprint)).toBe(ownerUnavailable);
        expect(f.entries.has(f.id)).toBe(ownerUnavailable);
        expect(next.candidates).toEqual(ownerUnavailable ? [f.id] : []);
      },
    );
  },
);

test("scratch:gc prunes a mixed root here and keeps the other engine's group", async () => {
  await withDestroyFixture({ foreignInventory: true }, async (f) => {
    const recordedBefore = JSON.stringify(
      f.inventoryGroups().find((group) => group.engine.fingerprint !== f.currentEngine.fingerprint),
    );

    const report = await runGc(f);

    expect(report.reaped).toEqual([f.id]);
    expect(report.errors).toEqual([]);
    // This engine's resources were cleaned up.
    expect(f.calls).toContain(`cleanup:${f.id}:releaseCaches=true`);
    // The other engine's group is byte-identical and no warning claims it was forgotten.
    expect(
      JSON.stringify(
        f.inventoryGroups().find((group) => group.engine.fingerprint !== f.currentEngine.fingerprint),
      ),
    ).toBe(recordedBefore);
    expect(forgotWarnings(f.events)).toEqual([]);
    expect(f.entries.size).toBe(0);
  });
});

test("an explicit scratch:destroy forgets the other engine's group with a warning", async () => {
  await withDestroyFixture({ foreignInventory: true }, async (f) => {
    await runDestroy(f);

    expect(f.calls).toContain(`cleanup:${f.id}:releaseCaches=true`);
    expect(f.inventoryGroups().map((group) => group.engine.fingerprint)).toEqual([
      f.currentEngine.fingerprint,
    ]);
    const warnings = forgotWarnings(f.events);
    expect(warnings).toHaveLength(1);
  });
});

test.each([
  ["foreign", false],
  ["mixed", false],
  ["unreadable", false],
  ["orphan", true],
  ["foreign", true],
  ["mixed", true],
  ["unreadable", true],
  ["foreign", "other-provider"],
] as const)(
  "scratch:destroy without an applied receipt reaps eligible orphans (%s, desired cache=%s)",
  async (lookalikeInventory, cached) => {
    await withDestroyFixture({ ownershipOnly: true, lookalikeInventory }, async (f) => {
      if (cached)
        await seedScratchPlan(
          f.instanceRoot,
          cached === "other-provider" ? { ...f.plan, provider: ProviderId.make("docker") } : f.plan,
        );
      expect(f.receipt()).toBeUndefined();
      const before = f.inventoryGroups().map(({ engine }) => engine.fingerprint);
      if (lookalikeInventory === "unreadable") {
        await expect(runDestroy(f)).rejects.toMatchObject({
          _tag: "ScratchAppError",
          cause: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
        });
      } else {
        await runDestroy(f);
      }

      const cleanup = f.calls.filter(
        (call) => call === "orphan-volume:remove" || call.startsWith("cleanup:"),
      );
      expect(cleanup).toEqual(
        lookalikeInventory === "mixed"
          ? ["orphan-volume:remove", `cleanup:${f.id}:releaseCaches=true`]
          : lookalikeInventory === "orphan"
            ? ["orphan-volume:remove"]
            : [],
      );
      if (lookalikeInventory === "foreign" || lookalikeInventory === "unreadable")
        expect(f.calls).not.toContain("orphan-volume:list");
      expect(f.calls.includes("router:reconcile-networks")).toBe(
        lookalikeInventory === "mixed" || lookalikeInventory === "orphan",
      );
      expect(f.calls).not.toContain("stop");
      expect(f.inventoryGroups().map((group) => group.engine.fingerprint)).toEqual(
        lookalikeInventory === "foreign"
          ? []
          : lookalikeInventory === "mixed"
            ? [f.currentEngine.fingerprint]
            : before,
      );
      expect(f.entries.has(f.id)).toBe(lookalikeInventory === "unreadable");
    });
  },
);

test.each(["reselection", "no-marker-reader", "volume-list", "volume-inspect"] as const)(
  "scratch orphan cleanup refuses a replacement store even with the same volume generation (%s)",
  async (switchStorage) => {
    await withDestroyFixture(
      { ownershipOnly: true, lookalikeInventory: "mixed", switchStorage },
      async (f) => {
        await seedScratchPlan(f.instanceRoot, f.plan);
        const before = [...f.survivingVolumes];
        const result = await runDestroy(f).then(
          () => ({ outcome: "destroyed" }),
          (error: unknown) => ({ outcome: "refused", error }),
        );
        expect([...f.survivingVolumes]).toEqual(before);
        expect(result).toMatchObject({
          outcome: "refused",
          error: { _tag: "ScratchAppError", cause: { operation: "storage-identity" } },
        });
        expect(f.entries.has(f.id)).toBe(true);
        expect(f.inventoryGroups()).toHaveLength(2);
      },
    );
  },
);

test.each([
  { evidence: "legacy Podman label", labels: { volumeProvider: "podman" }, removed: false },
  { evidence: "legacy Docker label", labels: { volumeProvider: "docker" }, removed: true },
  { evidence: "no provider proof", labels: {}, removed: false },
  { evidence: "Docker selector", labels: { volumeSelector: "docker" }, removed: true },
  {
    evidence: "Podman labels",
    labels: { volumeSelector: "podman", volumeProvider: "podman" },
    removed: false,
  },
  { evidence: "Podman selector only", labels: { volumeSelector: "podman" }, removed: false },
  {
    evidence: "conflicting provider label",
    labels: { volumeSelector: "podman", volumeProvider: "docker" },
    removed: false,
  },
  {
    evidence: "malformed selector with Docker label",
    labels: { volumeSelector: "malformed", volumeProvider: "docker" },
    removed: false,
  },
] as const)(
  "scratch:destroy without a receipt or cache removes only independently owned volumes through an alias ($evidence)",
  async ({ labels, removed }) => {
    await withDestroyFixture(
      {
        ownershipOnly: true,
        lookalikeInventory: "foreign",
        compatibilityAlias: labels,
      },
      async (f) => {
        const before = [...f.survivingVolumes];
        expect(f.receipt()).toBeUndefined();
        expect(await Bun.file(`${f.instanceRoot}/plan.bin`).exists()).toBe(false);

        await runDestroy(f);

        expect([...f.survivingVolumes]).toEqual(
          removed ? before.filter((identity) => identity !== f.currentEngine.fingerprint) : before,
        );
        expect(f.inventoryGroups()).toEqual([]);
        expect(forgotWarnings(f.events)).toHaveLength(1);
      },
    );
  },
);
