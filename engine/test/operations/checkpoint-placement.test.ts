import { expect, spyOn, test } from "bun:test";
import type { AppliedAppPlan } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { storeA } from "./checkpoint-plan-fixture.ts";
import { file, savedSqliteFile } from "./checkpoint-sqlite-fixture.ts";

const recorded = { fingerprint: "first", endpoint: "unix:///first.sock" };
const withPlacement = (plan: AppliedAppPlan, provider: RuntimeProviderShape) =>
  Effect.updateService(RuntimeProviderRegistry, (registry) => ({
    ...registry,
    resolveAppliedPlan: () => Effect.succeed({ ...plan, engineIdentity: recorded }),
    select: () => Effect.succeed(provider),
  }));

test.each(["capture", "restore"] as const)(
  "checkpoint %s refuses a different engine before inspecting or suspending SQLite holders",
  (operation) =>
    withApp(async ({ applied, provider, provide }) => {
      const selected = {
        ...provider,
        engineIdentity: { fingerprint: "second", endpoint: "unix:///second.sock" },
        inspectAppliedFileSync: () => Effect.succeed({ status: "ordinary" as const }),
      };
      const checkpoint = Effect.gen(function* () {
        if (operation === "capture") return yield* createAppCheckpoint({ stores: [file] });
        const saved = yield* savedSqliteFile(applied);
        return yield* restoreAppCheckpoint({ reference: saved.id });
      });
      const methods = [
        "inspectAppliedFileSync",
        "locateVolume",
        "inspect",
        "suspend",
        "pullArtifact",
        "run",
        "importVolume",
      ] as const;
      const spies = methods.map((name) => [name, spyOn(selected, name)] as const);
      try {
        const failure = await Effect.runPromise(
          provide(checkpoint.pipe(withPlacement(applied, selected), Effect.flip)),
        );
        const calls = spies.flatMap(([name, spy]) => (spy.mock.calls.length ? [name] : []));
        expect({ error: failure._tag, calls }).toEqual({ error: "AppPlacementError", calls: [] });
        expect(failure.message).toContain(recorded.endpoint);
        expect(failure.message).toContain(selected.engineIdentity.endpoint);
      } finally {
        for (const [, spy] of spies) spy.mockRestore();
      }
    }, "sqlite-on-volume"),
);

test("a connection alias of the applied engine can capture and restore a checkpoint", () =>
  withApp(async ({ applied, provider, provide }) => {
    const placement = withPlacement(applied, {
      ...provider,
      engineIdentity: { ...recorded, endpoint: "unix:///alias.sock" },
    });
    const saved = await Effect.runPromise(provide(createAppCheckpoint({ stores: [storeA] }).pipe(placement)));
    const restored = await Effect.runPromise(
      provide(restoreAppCheckpoint({ reference: saved.id }).pipe(placement)),
    );
    expect(restored.restored).toEqual([storeA]);
  }));
