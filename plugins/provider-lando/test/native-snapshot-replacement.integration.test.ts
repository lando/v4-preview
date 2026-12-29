import { expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect } from "effect";
import { skipNativeSnapshot, snapshotFixture } from "./support/volume-snapshot-fixture.ts";

const live = resolveLiveProviderSocket();

test.skipIf(skipNativeSnapshot(live))(
  "stale native snapshot removal refuses a replacement at the same id and leaves it restorable",
  async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fx = yield* snapshotFixture(live);
          const { provider, volume } = fx;
          const inspect = provider.inspectVolumeSnapshot;
          if (!inspect) throw new TypeError("Cannot verify native images");
          const snapshotId = crypto.randomUUID();
          expect((yield* fx.inspectImage(snapshotId)).status).toBe(404);

          const capture = Effect.fnUntraced(function* (payload: string) {
            yield* fx.write(payload);
            expect(yield* fx.read).toBe(payload);
            const snapshot = yield* Effect.acquireRelease(
              provider.snapshotVolume({ volume, snapshotId }),
              (ref) =>
                Effect.gen(function* () {
                  expect(ref).toMatchObject({ id: snapshotId, provider: "lando", format: "native" });
                  yield* provider.removeVolumeSnapshot(ref, { startRuntime: false });
                  expect((yield* inspect(ref)).status).toBe("absent");
                }).pipe(Effect.scoped, Effect.orDie),
            );
            expect((yield* inspect(snapshot)).status).toBe("present");
            return snapshot;
          });

          const scenario = Effect.gen(function* () {
            // Close the original's cleanup scope before reusing its tag.
            const original = yield* Effect.scoped(capture("payload-A"));
            const replacement = yield* capture("payload-B");
            expect(replacement.digest).not.toBe(original.digest);
            yield* fx.write("payload-C");
            expect(yield* fx.read).toBe("payload-C");

            const stale = yield* Effect.result(Effect.scoped(provider.removeVolumeSnapshot(original)));
            expect(stale).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "VolumeOperationError", operation: "removeVolumeSnapshot" },
            });
            expect((yield* inspect(replacement)).status).toBe("present");
            yield* provider.restoreVolume({
              snapshot: replacement,
              target: volume,
              expectedTargetGeneration: yield* fx.generation,
              overwrite: true,
            });
            expect(yield* fx.read).toBe("payload-B");
          });
          yield* withPhysicalVolumeLock(fx.stateStore, fx.lock, Effect.scoped(scenario));
        }),
      ),
    );
  },
  180_000,
);
