import { expect, test } from "bun:test";
import { ScratchAppService } from "@lando/sdk/services";
import { Effect } from "effect";
import { runDestroy, withDestroyFixture } from "./destroy-fixture.ts";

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
