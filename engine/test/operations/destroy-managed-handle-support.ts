import { Context, Effect, Scope } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { appOperations } from "../../src/app/operations.ts";
import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";

export const openManagedHandle = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  finalize: Effect.Effect<void>,
) {
  const runtimeScope = yield* Effect.scope;
  const lifecycle = yield* makeAppLifecycle(yield* Scope.fork(runtimeScope, "sequential"));
  const scope = yield* lifecycle.stageFresh;
  yield* Scope.addFinalizer(scope, finalize);
  yield* lifecycle.replaceCurrent(scope);
  const runtime = yield* Effect.context();
  return makeAppHandle(
    target,
    Context.makeUnsafe<AppHandleRuntimeServices>(Context.omit(Scope.Scope)(runtime).mapUnsafe),
    appOperations,
    lifecycle,
  );
});
