import { expect, test } from "bun:test";
import { AppPlanner, LandofileService } from "@lando/sdk/services";
import { Effect } from "effect";
import { loadUserLandofile } from "../../src/landofile/app-resolution.ts";
import { listAppStorage } from "../../src/operations/storage-list.ts";
import { previewStoragePrune } from "../../src/operations/storage-prune.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

test("storage list and prune observe reconcile a renamed data name as existing", async () => {
  // Given a folder whose stored data name differs from its current Landofile name, and a
  // supervised stop signal only a create would refuse
  const h = await makeExistingPlanHarness({
    document: supervisedStopDocument({ name: "renamed-app" }),
  });
  try {
    const applied = await Effect.runPromise(
      Effect.gen(function* () {
        const landofile = yield* loadUserLandofile(yield* LandofileService);
        const planner = yield* AppPlanner;
        return yield* planner.plan(landofile, {
          capabilities: "available",
          dataName: "original-data",
          purpose: "existing",
        });
      }).pipe(Effect.provide(h.layer)),
    );
    h.setApplied(applied);

    // When storage list and prune observation reconcile the renamed data name
    const listed = await Effect.runPromise(listAppStorage().pipe(Effect.provide(h.layer)));
    const prune = await Effect.runPromise(previewStoragePrune().pipe(Effect.provide(h.layer)));

    // Then both keep the existing purpose instead of refusing the stop signal as a create
    expect(listed.app).toBe("renamed-app");
    expect(prune.app).toBe("renamed-app");
  } finally {
    await h.cleanup();
  }
});
