import type { AppHandleRuntimeServices } from "@lando/engine/app/handle";
import type { ResolvedAppTarget } from "@lando/engine/landofile/app-resolution";
import { provideRuntime, runtimeServiceContext } from "@lando/engine/runtime/observability";
import * as ScratchRegistryLayer from "@lando/engine/scratch-app/registry";
import * as ScratchResourceScannerLayer from "@lando/engine/scratch-app/scanner";
import * as ScratchAppServiceLayer from "@lando/engine/scratch-app/service";
import { acquireScratchAppWithPlan, scratchProjectRoot } from "@lando/engine/scratch-app/service";
import type { App, AppSelector, LandoRuntime, ScratchAcquireError } from "@lando/sdk/app";
import type { AppResolveError, ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { type RuntimeCwd, type ScratchAcquireInput, ScratchAppService } from "@lando/sdk/services";
import { type Context, Effect, Layer, Scope } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { type LandoRuntimeOptions, makeLandoRuntime } from "../runtime/layer";
import * as ScratchInitAppPortLayer from "../runtime/scratch-init-port.ts";
import { buildAppHandle, resolveApp } from "./resolve";

type RuntimeContext = Context.Context<AppHandleRuntimeServices | ScratchAppService | RuntimeCwd>;

/**
 * Options for {@link openLandoRuntime}. Extends the runtime layer options with
 * an optional `scratch` construction: when present, the runtime acquires one
 * scratch app in the caller's scope and `runtime.app()` resolves to it by default.
 */
export type OpenLandoRuntimeOptions = LandoRuntimeOptions & {
  readonly scratch?: ScratchAcquireInput;
};

/**
 * Acquires one Lando runtime in the caller's `Scope` and returns an object whose
 * `app`, `scratch`, and `run` methods are bound to that retained runtime. The
 * runtime tears down when the caller's scope closes. A no-selector `app()` call
 * resolves from the construction-time `cwd` (captured once), or the acquired
 * scratch app when the runtime is constructed with `scratch`.
 */
export const openLandoRuntime = Effect.fn("LandoRuntime.open")(function* (
  options: OpenLandoRuntimeOptions,
): Effect.fn.Return<
  LandoRuntime,
  ConfigError | LandoRuntimeBootstrapError | ScratchAcquireError,
  Scope.Scope
> {
  const { scratch: scratchInput, ...runtimeOptions } = options;
  const capturedCwd = AbsolutePath.make(runtimeOptions.cwd ?? (yield* CliInvocation).cwd);
  const appLayer = makeLandoRuntime({ bootstrap: "app", ...runtimeOptions } as LandoRuntimeOptions & {
    readonly bootstrap: "app";
  });
  const scratchDeps = Layer.mergeAll(
    appLayer,
    ScratchRegistryLayer.ScratchRegistry.layer.pipe(Layer.provide(appLayer)),
    ScratchResourceScannerLayer.ScratchResourceScanner.layer.pipe(Layer.provide(appLayer)),
    ScratchInitAppPortLayer.layer.pipe(Layer.provide(appLayer)),
  );
  const layer = Layer.mergeAll(scratchDeps, ScratchAppServiceLayer.layer.pipe(Layer.provide(scratchDeps)));
  const context: RuntimeContext = runtimeServiceContext(yield* Layer.build(layer));
  const runtimeScope = yield* Effect.scope;

  const defaultTarget: ResolvedAppTarget | undefined =
    scratchInput === undefined
      ? undefined
      : yield* acquireScratchAppWithPlan(scratchInput).pipe(
          // The handle owns the managed root; tooling and Landofile lookups use the project it binds.
          Effect.map(({ handle, plan }) => ({
            plan,
            root: AbsolutePath.make(scratchProjectRoot(plan)),
            app: handle.app,
          })),
          (program) => provideRuntime(program, context),
        );

  const run = Effect.fn("LandoRuntime.run")((program: Effect.Effect<unknown, unknown, unknown>) =>
    provideRuntime(program, context),
  ) as LandoRuntime["run"];

  const app = Effect.fn("LandoRuntime.app")((selector?: AppSelector): Effect.Effect<App, AppResolveError> => {
    if (selector === undefined && defaultTarget !== undefined) {
      return buildAppHandle(defaultTarget).pipe(Effect.provideService(Scope.Scope, runtimeScope), (program) =>
        provideRuntime(program, context),
      );
    }
    return resolveApp(selector ?? { cwd: capturedCwd }).pipe(
      Effect.provideService(Scope.Scope, runtimeScope),
      (program) => provideRuntime(program, context),
    );
  });

  return {
    app,
    scratch: Effect.fn("LandoRuntime.scratch")((input) =>
      ScratchAppService.pipe(
        Effect.flatMap((service) => service.acquire(input)),
        (program) => provideRuntime(program, context),
      ),
    ),
    run,
  };
});
