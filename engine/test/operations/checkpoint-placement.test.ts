import { expect, spyOn, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppliedAppPlan } from "@lando/sdk/schema";
import { type ProviderError, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA } from "./checkpoint-plan-fixture.ts";
import { recoverableSwap } from "./checkpoint-publication-fixture.ts";
import { file, savedSqliteFile } from "./checkpoint-sqlite-fixture.ts";

const recorded = { fingerprint: "first", endpoint: "unix:///first.sock" };
const withPlacement = (plan: AppliedAppPlan, provider: RuntimeProviderShape) => {
  const applied = { ...plan, engineIdentity: recorded };
  return Effect.updateService(RuntimeProviderRegistry, (registry) => ({
    ...registry,
    appliedPlansFor: () => Effect.succeed([applied]),
    resolveAppliedPlan: () => Effect.succeed(applied),
    select: () => Effect.succeed(provider),
  }));
};

const coldPlacement = (plan: AppliedAppPlan, provider: RuntimeProviderShape, inspectSync: boolean) => {
  let preparations = 0;
  const observe = Effect.fnUntraced(function* <A>(operation: string, read: Effect.Effect<A, ProviderError>) {
    if (preparations === 0)
      return yield* new ProviderUnavailableError({
        providerId: provider.id,
        operation,
        message: `Cannot ${operation} while the engine is offline.`,
        remediation: "Prepare the engine first.",
      });
    return yield* read;
  });
  const placement = withPlacement(plan, {
    ...provider,
    engineIdentity: recorded,
    ensureReady: Effect.sync(() => {
      preparations++;
    }),
    ...(inspectSync && {
      inspectAppliedFileSync: () =>
        observe("inspectAppliedFileSync", Effect.succeed({ status: "ordinary" as const })),
    }),
    locateVolume: (...args) => observe("locateVolume", provider.locateVolume(...args)),
    inspect: (target) => observe("inspect", provider.inspect(target)),
    volumeHolders: (...args) => observe("volumeHolders", provider.volumeHolders(...args)),
    listVolumeSnapshots: () =>
      observe(
        "listVolumeSnapshots",
        provider.listVolumeSnapshots?.() ?? Effect.die("Missing snapshot inventory."),
      ),
  });
  return { placement, preparations: () => preparations };
};

test.each(["capture", "restore", "native restore", "restore with a pending swap"] as const)(
  "checkpoint %s prepares a cold engine once and leaves stopped holders offline",
  (operation) =>
    withApp(
      async (app) => {
        const { applied, provider, provide } = app;
        const saved = operation === "capture" ? undefined : await app.capture();
        const swap = operation === "restore with a pending swap" ? await recoverableSwap(app) : undefined;
        if (!swap) {
          await app.stop(alpha);
          await app.stop(peer);
        }
        await app.stop(beta);
        const before = await app.runtimes();
        const { placement, preparations } = coldPlacement(applied, provider, swap !== undefined);

        if (saved === undefined) {
          const capture = createAppCheckpoint({ stores: [storeA] });
          const checkpoint = await Effect.runPromise(provide(capture.pipe(placement)));
          expect(checkpoint.members.map(({ store }) => store)).toEqual([storeA]);
        } else {
          let atConfirmation: number | undefined;
          const restore = restoreAppCheckpoint({ reference: saved.id, services: [alpha] }, () =>
            Effect.sync(() => {
              atConfirmation = preparations();
            }),
          );
          const result = await Effect.runPromise(provide(restore.pipe(placement)));
          expect(atConfirmation).toBe(0);
          expect(result.restored).toEqual([storeA]);
          if (swap) expect(await swap.record()).toBeNull();
        }
        expect(preparations()).toBe(1);
        expect(await app.runtimes()).toEqual(before);
      },
      operation === "native restore" ? "native" : "volumes",
    ),
);

test.each(["capture", "restore"] as const)(
  "checkpoint %s refuses a different engine before inspecting or suspending SQLite holders",
  (operation) =>
    withApp(async ({ applied, provider, provide }) => {
      const selected = {
        ...provider,
        engineIdentity: { fingerprint: "second", endpoint: "unix:///second.sock" },
        ensureReady: Effect.die("Must not start the wrong engine."),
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
        "volumeHolders",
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
