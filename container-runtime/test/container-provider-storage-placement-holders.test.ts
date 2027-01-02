import { expect, test } from "bun:test";
import { AbsolutePath, appliedPlanRecord, planDataId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { makeProcessTestDir } from "../../scripts/test-preload-teardown.ts";
import {
  firstUuid,
  fixture,
  plan,
  providerId,
} from "./support/container-provider-storage-placement-fixture.ts";
import { NOW, helperEngine, helperLabels, staleHelper } from "./support/stale-helper-engine.ts";

test.each(["unchanged", "replaced during helper inspection", "missing", "read-only"] as const)(
  "#4426 holder lookup only reclaims stale helpers from the verified store (%s)",
  async (store) => {
    const root = AbsolutePath.make(makeProcessTestDir("lando-storage-holders-"));
    const app = { ...plan, root };
    const stale = staleHelper("stale");
    const daemon = helperEngine([{ ...stale, labels: helperLabels(providerId) }]);
    const native = fixture(store === "missing" || store === "read-only" ? undefined : firstUuid, false, root);
    const { operations } = native.assemble(true, (input) =>
      daemon.api.request(input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (store === "replaced during helper inspection" && input.path === "/containers/stale/json")
              native.switchStore();
          }),
        ),
        Effect.orDie,
      ),
    );
    const original = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
    if (original === undefined) throw new Error("Fixture has no storage marker.");
    await Effect.runPromise(native.persistPlan({ ...appliedPlanRecord(app), engineIdentity: original }));
    const holder = { id: stale.id, name: stale.id, idle: true, helper: true };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        if (store === "unchanged" || store === "replaced during helper inspection")
          expect(yield* native.podmanStorage.read()).toEqual(original);
        return yield* Effect.result(
          operations.volumeHolders(
            { app: planDataId(app), store: "data" },
            store === "read-only" ? undefined : { reclaimStaleHelpers: true },
          ),
        );
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(daemon.containers.has(stale.id)).toBe(store !== "unchanged");
    expect(native.writes).toEqual([]);
    switch (store) {
      case "missing":
        expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
        break;
      case "unchanged":
        expect(result).toMatchObject({ _tag: "Success", success: [] });
        break;
      case "replaced during helper inspection":
      case "read-only":
        expect(result).toMatchObject({ _tag: "Success", success: [holder] });
        break;
    }
  },
);
