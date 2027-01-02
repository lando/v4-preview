import { bindApp, bindRun } from "@lando/engine/app/handle";
import { provideRuntime, runtimeServiceContext } from "@lando/engine/runtime/observability";
import { acquireScratchAppWithPlan, scratchProjectRoot } from "@lando/engine/scratch-app/service";
import type { LandoRuntime, ScratchAcquireError } from "@lando/sdk/app";
import {
  AppResolveError,
  type ConfigError,
  type LandoInUseError,
  LandoRuntimeBootstrapError,
  ScratchAppError,
} from "@lando/sdk/errors";
import { AbsolutePath, type BootstrapLevel } from "@lando/sdk/schema";
import { type ScratchAcquireInput, ScratchAppService } from "@lando/sdk/services";
import { Effect, Layer, type Scope, type Tracer } from "effect";
import type { LandoRuntimeOptions } from "../runtime/layer";
import type { GuaranteedBootstrapServices } from "../runtime/layers/index";
import { makeLandoRuntime } from "./held-runtime-layer";
import { bindWorktrees, unavailableWorktrees } from "./worktrees";

/** The scratch input acquires the default app in the caller's scope. */
export type OpenLandoRuntimeOptions = LandoRuntimeOptions & {
  readonly scratch?: ScratchAcquireInput;
};

const unavailableApp = (bootstrap: BootstrapLevel) =>
  Effect.fn("LandoRuntime.app")(() =>
    Effect.fail(
      new AppResolveError({
        message: `The "${bootstrap}" runtime cannot resolve an app.`,
        reason: "mismatch",
        detail: "bootstrap",
        remediation: 'Open the runtime with bootstrap: "app" or bootstrap: "scratch".',
      }),
    ),
  );

const unavailableScratch = (bootstrap: BootstrapLevel) =>
  Effect.fn("LandoRuntime.scratch")(() =>
    Effect.fail(
      new ScratchAppError({
        message: `The "${bootstrap}" runtime cannot acquire a scratch app.`,
        operation: "acquire",
        remediation: 'Open the runtime with bootstrap: "scratch", or omit bootstrap.',
      }),
    ),
  );

const openRetainedRuntime = Effect.fn("LandoRuntime.open")(function* (options: OpenLandoRuntimeOptions) {
  const { scratch: scratchInput, bootstrap = "scratch", ...runtimeOptions } = options;
  if (scratchInput !== undefined && bootstrap !== "scratch") {
    return yield* new LandoRuntimeBootstrapError({
      message: `The "${bootstrap}" runtime cannot be opened with a scratch app.`,
      stage: "minimal",
      remediation: 'Set bootstrap: "scratch", omit bootstrap, or remove the scratch input.',
    });
  }

  if (bootstrap === "scratch") {
    const context = runtimeServiceContext(
      yield* Layer.build(makeLandoRuntime({ ...runtimeOptions, bootstrap })),
    );
    const defaultTarget =
      scratchInput === undefined
        ? undefined
        : yield* provideRuntime(
            acquireScratchAppWithPlan(scratchInput).pipe(
              // The handle owns the managed root; tooling and Landofile lookups use the project it binds.
              Effect.map(({ handle, plan }) => ({
                plan,
                root: AbsolutePath.make(scratchProjectRoot(plan)),
                app: handle.app,
              })),
            ),
            context,
          );
    return {
      run: bindRun(context),
      app: bindApp(context, yield* Effect.scope, defaultTarget),
      worktrees: bindWorktrees(context),
      scratch: Effect.fn("LandoRuntime.scratch")((input: ScratchAcquireInput) =>
        provideRuntime(
          ScratchAppService.use((service) => service.acquire(input)),
          context,
        ),
      ),
    };
  }

  if (bootstrap === "app") {
    const held = makeLandoRuntime({ ...runtimeOptions, bootstrap });
    const { openRetainedApp } = yield* Effect.promise(() => import("@lando/engine/app/handle"));
    const retained = yield* openRetainedApp(held, bindWorktrees);
    return { ...retained, scratch: unavailableScratch(bootstrap) };
  }

  const context = runtimeServiceContext(
    yield* Layer.build(makeLandoRuntime({ ...runtimeOptions, bootstrap })),
  );
  return {
    run: bindRun(context),
    app: unavailableApp(bootstrap),
    worktrees: unavailableWorktrees(bootstrap),
    scratch: unavailableScratch(bootstrap),
  };
});

type OpenRuntime<Level extends BootstrapLevel> = Effect.Effect<
  LandoRuntime<Exclude<GuaranteedBootstrapServices<Level>, Scope.Scope | Tracer.ParentSpan>>,
  ConfigError | LandoInUseError | LandoRuntimeBootstrapError | ScratchAcquireError,
  Scope.Scope
>;

/**
 * Acquires one retained runtime in the caller's scope at the selected bootstrap
 * tier. App handles and worktrees require the app or scratch tier. Scratch acquisition requires
 * the scratch tier, which is also the default.
 */
export function openLandoRuntime(
  options: OpenLandoRuntimeOptions & { readonly bootstrap?: undefined },
): OpenRuntime<"scratch">;
export function openLandoRuntime<Level extends BootstrapLevel>(
  options: OpenLandoRuntimeOptions & { readonly bootstrap: Level },
): OpenRuntime<Level>;
export function openLandoRuntime<Level extends BootstrapLevel>(
  options: OpenLandoRuntimeOptions & { readonly bootstrap?: Level },
): OpenRuntime<Level | "scratch">;
export function openLandoRuntime(options: OpenLandoRuntimeOptions) {
  return openRetainedRuntime(options);
}
