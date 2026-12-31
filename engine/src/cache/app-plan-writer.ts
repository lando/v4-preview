import { CacheService } from "@lando/sdk/services";
import { PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { Context, Effect, Exit, FiberSet, Layer, Option } from "effect";
import { RuntimeShutdownSignal } from "../runtime/interrupt.ts";
import { writeCachedAppPlan } from "./app-plan.ts";
import { appPlanCachePath } from "./paths.ts";

type Write = Effect.Effect<void>;
type PendingPath = { next: Write | undefined };

// Every command waits here for a write it can do without, and a stalled Windows permissions helper takes a minute.
const DRAIN_BUDGET = "2 seconds";

export class AppPlanCacheWriter extends Context.Service<
  AppPlanCacheWriter,
  { readonly submit: (path: string, write: Write) => Effect.Effect<void> }
>()("@lando/engine/AppPlanCacheWriter") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const pending = yield* FiberSet.make<void>();
      const paths = new Map<string, PendingPath>();
      let drainTimedOut = false;
      const signal = yield* RuntimeShutdownSignal;
      const canceled =
        signal === undefined
          ? Effect.never
          : Effect.callback<void>((resume) => {
              if (signal.aborted) return resume(Effect.void);
              const abort = () => resume(Effect.void);
              signal.addEventListener("abort", abort, { once: true });
              return Effect.sync(() => signal.removeEventListener("abort", abort));
            });
      // Drain before the set interrupts remaining fibers. A signal that arrives during a
      // successful close can't change its Exit, but can still end the best-effort drain.
      yield* Effect.addFinalizer((exit) =>
        Exit.isSuccess(exit)
          ? FiberSet.awaitEmpty(pending).pipe(
              Effect.raceFirst(canceled),
              Effect.timeoutOrElse({
                duration: DRAIN_BUDGET,
                orElse: () =>
                  Effect.sync(() => {
                    drainTimedOut = true;
                  }),
              }),
            )
          : Effect.void,
      );
      return AppPlanCacheWriter.of({
        submit: (path, write) =>
          Effect.gen(function* () {
            const active = paths.get(path);
            if (active !== undefined) {
              active.next = write;
              return;
            }
            const slot: PendingPath = { next: undefined };
            paths.set(path, slot);
            yield* FiberSet.run(
              pending,
              Effect.gen(function* () {
                let next: Write | undefined = write;
                while (next !== undefined) {
                  yield* next;
                  next = slot.next;
                  slot.next = undefined;
                }
                paths.delete(path);
              }).pipe(
                // The drain has no loggers of its own, so the write it gave up on reports it.
                Effect.onInterrupt(() =>
                  drainTimedOut
                    ? Effect.logDebug(
                        `Stopped waiting for the app plan cache write after ${DRAIN_BUDGET}.${process.platform === "win32" ? " The file permissions helper may not be answering." : ""}`,
                      )
                    : Effect.void,
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (paths.get(path) === slot) paths.delete(path);
                  }),
                ),
              ),
              { startImmediately: false },
            );
          }).pipe(Effect.uninterruptible), // Reserve the path and register its worker together.
      });
    }),
  );
}

export const publishAppPlanCache = Effect.fnUntraced(function* (
  cache: Context.Service.Shape<typeof CacheService>,
  input: Parameters<typeof writeCachedAppPlan>[0],
) {
  const writer = yield* Effect.serviceOption(AppPlanCacheWriter);
  const write = writeCachedAppPlan(input).pipe(
    Effect.provideService(CacheService, cache),
    Effect.asVoid,
    Effect.catch(({ cause }) =>
      Effect.logDebug(
        cause instanceof PrivateFileAccessError && cause.reason === "timeout"
          ? "The Windows file permissions helper did not answer in time, so the app plan was not cached."
          : "The app plan could not be cached.",
      ),
    ),
  );
  yield* Option.match(writer, {
    onNone: () => write,
    onSome: (writer) => writer.submit(appPlanCachePath(input.cacheRoot, input.appName, input.appRoot), write),
  });
});
