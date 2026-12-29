import type { ResolvedAppTarget } from "@lando/engine/landofile/app-resolution";
import { provideRuntime, runtimeServiceContext } from "@lando/engine/runtime/observability";
import { acquireScratchAppWithPlan, scratchProjectRoot } from "@lando/engine/scratch-app/service";
import type { App, AppSelector, LandoRuntime, ScratchAcquireError } from "@lando/sdk/app";
import {
  AppResolveError,
  type ConfigError,
  type LandoInUseError,
  LandoRuntimeBootstrapError,
  ScratchAppError,
} from "@lando/sdk/errors";
import { AbsolutePath, type BootstrapLevel } from "@lando/sdk/schema";
import { RuntimeCwd, type ScratchAcquireInput, ScratchAppService } from "@lando/sdk/services";
import { Context, Effect, Layer, Scope, type Tracer } from "effect";
import type { AppRuntimeServices, LandoRuntimeOptions } from "../runtime/layer";
import type { GuaranteedBootstrapServices } from "../runtime/layers/index";
import { makeLandoRuntime } from "./held-runtime-layer";
import { buildAppHandle, resolveApp } from "./resolve";
import { bindWorktrees, unavailableWorktrees } from "./worktrees";

/** The scratch input acquires the default app in the caller's scope. */
export type OpenLandoRuntimeOptions = LandoRuntimeOptions & {
  readonly scratch?: ScratchAcquireInput;
};

const bindRun = <Services>(context: Context.Context<Services>) => {
  const services = Context.omit(Scope.Scope)(context);
  return Effect.fn("LandoRuntime.run")(<A, E, R>(program: Effect.Effect<A, E, R>) =>
    provideRuntime(program, services),
  );
};

const bindApp = (
  context: Context.Context<AppRuntimeServices>,
  runtimeScope: Scope.Scope,
  defaultTarget?: ResolvedAppTarget,
) => {
  const capturedCwd = AbsolutePath.make(Context.get(context, RuntimeCwd));
  return Effect.fn("LandoRuntime.app")((selector?: AppSelector): Effect.Effect<App, AppResolveError> => {
    const program =
      selector === undefined && defaultTarget !== undefined
        ? buildAppHandle(defaultTarget)
        : resolveApp(selector ?? { cwd: capturedCwd });
    return provideRuntime(Effect.provideService(program, Scope.Scope, runtimeScope), context);
  });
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
    const context = runtimeServiceContext(
      yield* Layer.build(makeLandoRuntime({ ...runtimeOptions, bootstrap })),
    );
    return {
      run: bindRun(context),
      app: bindApp(context, yield* Effect.scope),
      worktrees: bindWorktrees(context),
      scratch: unavailableScratch(bootstrap),
    };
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
