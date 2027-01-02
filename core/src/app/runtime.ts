import { join } from "node:path";
import { composeIssuedExec } from "@lando/engine/app/handle";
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
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, type Tracer } from "effect";
import type { AppRuntimeServices, LandoRuntimeOptions } from "../runtime/layer";
import type { GuaranteedBootstrapServices } from "../runtime/layers/index";
import { makeLandoRuntime } from "./held-runtime-layer";
import { type BoundAppHandle, buildAppHandle, resolveBoundApp } from "./resolve";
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
  makeHandle?: BoundAppHandle,
) => {
  const capturedCwd = AbsolutePath.make(Context.get(context, RuntimeCwd));
  return Effect.fn("LandoRuntime.app")((selector?: AppSelector): Effect.Effect<App, AppResolveError> => {
    const program =
      selector === undefined && defaultTarget !== undefined
        ? buildAppHandle(defaultTarget)
        : resolveBoundApp(selector ?? { cwd: capturedCwd }, makeHandle);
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

// Only the fixed proof below selects a different composition. This argument
// is never taken from options, the runtime services or the returned handle.
const openRetainedRuntime = Effect.fn("LandoRuntime.open")(function* (
  options: OpenLandoRuntimeOptions,
  composition?: { readonly bind: (scope: Scope.Scope) => BoundAppHandle },
) {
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
    const runtimeScope = yield* Effect.scope;
    const makeHandle = (composition ?? composeIssuedExec()).bind(runtimeScope);
    return {
      run: bindRun(context),
      app: bindApp(context, runtimeScope, undefined, makeHandle),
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

/** Package-local fixed proof. Neither retained runtime nor issuance table escapes. */
export const runIssuedExecProof = Effect.fnUntraced(function* (root: AbsolutePath) {
  const fixture = yield* composeIssuedExec(root);
  const options = {
    bootstrap: "app",
    cwd: root,
    config: { userDataRoot: join(root, "data"), userCacheRoot: join(root, "cache") },
    configSources: { user: false, env: false },
    plugins: { policy: "bundled-only", layers: [fixture.layer] },
  } satisfies OpenLandoRuntimeOptions;
  const runtimeScope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const open = openRetainedRuntime(options, fixture).pipe(Effect.provideService(Scope.Scope, runtimeScope));
  const runtime = yield* open;
  const foreign = yield* open;
  yield* runtime.run(fixture.check);
  yield* foreign.run(fixture.check);
  const app = yield* runtime.app({ root });
  const sibling = yield* runtime.app({ root });
  const other = yield* foreign.app({ root });
  const probe = runtime.run(fixture.prove({ runtimeScope, app, sibling, other }));
  const evidence = yield* probe;
  const repeatedProofRefused = (yield* Effect.flip(probe))._tag === "ExecutionPolicyError";

  // Close while applied-state resolution is suspended, before buildAppHandle.
  fixture.pauseNext();
  const resolving = yield* Effect.forkChild(runtime.app({ root }));
  yield* Effect.raceFirst(
    Deferred.await(fixture.pause),
    Fiber.join(resolving).pipe(Effect.andThen(Effect.die("App resolution did not suspend"))),
  );
  yield* Scope.close(runtimeScope, Exit.void).pipe(
    Effect.ensuring(Deferred.succeed(fixture.resume, undefined)),
  );
  const late = yield* Fiber.join(resolving);
  return { ...evidence, repeatedProofRefused, lateIssuanceRefused: fixture.lateIssuanceRefused(late) };
});
