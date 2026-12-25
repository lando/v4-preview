import { CacheService } from "@lando/sdk/services";
import { Context, type Duration, Effect, Exit, FiberSet, Layer, Option } from "effect";
import { RuntimeShutdownSignal } from "../runtime/interrupt.ts";
import { writeCachedAppPlan } from "./app-plan.ts";
import { appPlanCachePath } from "./paths.ts";

type Write = Effect.Effect<void>;
type PendingPath = { next: Write | undefined };

export const AppPlanCacheDrainBudget = Context.Reference<Duration.Input>(
  "@lando/engine/AppPlanCacheDrainBudget",
  {
    defaultValue: () => "90 seconds",
  },
);

export class AppPlanCacheWriter extends Context.Service<
  AppPlanCacheWriter,
  { readonly submit: (path: string, write: Write) => Effect.Effect<void> }
>()("@lando/engine/AppPlanCacheWriter") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const pending = yield* FiberSet.make<void>();
      const paths = new Map<string, PendingPath>();
      const signal = yield* RuntimeShutdownSignal;
      const drainBudget = yield* AppPlanCacheDrainBudget;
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
              Effect.timeoutOption(drainBudget),
              Effect.asVoid,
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
  const write = writeCachedAppPlan(input).pipe(Effect.provideService(CacheService, cache), Effect.ignore);
  yield* Option.match(writer, {
    onNone: () => write,
    onSome: (writer) => writer.submit(appPlanCachePath(input.cacheRoot, input.appName, input.appRoot), write),
  });
});
