import { RedactionService } from "@lando/redaction/service";
import type {
  App,
  AppRemoteMutationOptions,
  AppRemoteRemoveOptions,
  AppRemoteSetupOptions,
  AppRemoteTestOptions,
  DestroyAppOptions,
  ExecAppOptions,
  InfoAppOptions,
  LandoRuntimeServices,
  LogsAppOptions,
  PreviewAppOptions,
  PruneStorageOptions,
  PullAppOptions,
  PushAppOptions,
  RebuildAppOptions,
  ResetStorageOptions,
  RestartAppOptions,
  ShareAppOptions,
  ShareStopAppOptions,
  StartAppOptions,
  StopAppOptions,
  ToolingOptions,
} from "@lando/sdk/app";
import type { AbsolutePath } from "@lando/sdk/schema";
import { createPayloadRedactor } from "@lando/sdk/secrets";
import type { BuildOrchestrator, RouterService, ShellRunner } from "@lando/sdk/services";
import { type EnvironmentValueResolver, EventService, Renderer } from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import type { Context, Scope } from "effect";
import { Effect, Stream } from "effect";
import { authorizeService } from "../execution/admission.ts";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import type { StartManagedScope } from "../operations/start-file-sync.ts";
import { requestedStopServices } from "../operations/stop-selection.ts";
import { provideRuntime, provideRuntimeStream } from "../runtime/observability.ts";
import { withOperationScope } from "../runtime/operation-scope.ts";
import type { IssuedApps } from "./issuance.ts";
import { type AppLifecycle, withStagedScope } from "./lifecycle.ts";
import type { AppOperations } from "./operations.ts";
import { confirmRemoteSyncWithInteraction } from "./remote-confirmation.ts";
import { makeRemoteSnapshot } from "./remote-snapshot.ts";

export type AppHandleRuntimeServices =
  | EnvironmentValueResolver
  | LandoRuntimeServices
  | BuildOrchestrator
  | PrivateFileAccessService
  | RouterService
  | ShellRunner
  | RedactionService;

/**
 * Builds a branded `App` handle. Injecting `ops` keeps CLI and TUI modules out
 * of the library import graph, while methods bind the captured runtime.
 */
export const makeAppHandle = (
  target: ResolvedAppTarget,
  runtime: Context.Context<AppHandleRuntimeServices>,
  ops: AppOperations,
  lifecycle: AppLifecycle,
): App => {
  const { plan, app: ref, root } = target;
  const remotes = makeRemoteSnapshot(target);
  const provide = <A, E, R>(program: Effect.Effect<A, E, R>) =>
    provideRuntime(withOperationScope(program), runtime);
  const withReplacement = <A, E, R>(use: (managed: StartManagedScope) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(lifecycle.current, (current) => {
      const replace = (resumeScope: Scope.Closeable) =>
        withStagedScope(lifecycle, (scope) =>
          use({
            scope,
            onStopped: lifecycle.replaceCurrent(scope),
            resume: {
              scope: resumeScope,
              beforeStart: current === undefined ? lifecycle.activate(resumeScope) : Effect.void,
            },
          }),
        );
      return current === undefined ? withStagedScope(lifecycle, replace) : replace(current);
    });
  const implementation = {
    id: plan.id,
    ref,
    root,
    plan: Effect.succeed(plan),
    start: Effect.fn("App.start")(function* (options?: StartAppOptions) {
      const current = yield* lifecycle.current;
      if (current !== undefined && options?.detached !== true && options?.reconcile !== true) {
        return yield* ops
          .startApp(options, target, {
            scope: current,
          })
          .pipe(provide);
      }
      if (options?.detached === true) {
        return yield* ops
          .startApp(options, target, undefined, { beforeStart: lifecycle.closeManaged })
          .pipe(provide);
      }
      return yield* withStagedScope(lifecycle, (scope) => {
        const activate = lifecycle.activate(scope);
        return ops
          .startApp(
            options,
            target,
            {
              scope,
              resume: {
                scope: current ?? scope,
                beforeStart: current === undefined ? activate : Effect.void,
              },
            },
            { beforeStart: options?.reconcile === true ? lifecycle.replaceCurrent(scope) : activate },
          )
          .pipe(provide);
      });
    }, lifecycle.serialize),
    // A selected stop leaves the managed scope open: running siblings still hold its workers and sessions.
    stop: (options?: StopAppOptions) =>
      lifecycle.serialize(
        ops
          .stopApp(
            options,
            target,
            requestedStopServices(options) === undefined ? lifecycle.closeManaged : undefined,
          )
          .pipe(provide),
      ),
    previewChanges: Effect.fn("App.previewChanges")((options: PreviewAppOptions) =>
      ops.previewAppChanges(options, target).pipe(provide),
    ),
    restart: Effect.fn("App.restart")(function* (options?: RestartAppOptions) {
      if (options?.services !== undefined && options.services.length > 0) {
        return yield* ops.restartApp(options, target).pipe(provide);
      }
      return yield* withReplacement((managed) => ops.restartApp(options, target, managed).pipe(provide));
    }, lifecycle.serialize),
    rebuild: Effect.fn("App.rebuild")(function* (options?: RebuildAppOptions) {
      if (options?.services !== undefined && options.services.length > 0) {
        // A worker a selected rebuild starts belongs to the handle's current managed scope.
        const scope = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const current = yield* lifecycle.current;
            const staged = current ?? (yield* lifecycle.stageFresh);
            if (current === undefined) yield* lifecycle.activate(staged);
            return staged;
          }),
        );
        return yield* ops.rebuildApp(options, target, { scope }).pipe(provide);
      }
      return yield* withReplacement((managed) => ops.rebuildApp(options, target, managed).pipe(provide));
    }, lifecycle.serialize),
    destroy: (options?: DestroyAppOptions) =>
      lifecycle.serialize(ops.destroyApp(options, target, lifecycle.destroyScope).pipe(provide)),
    info: Effect.fn("App.info")((options?: InfoAppOptions) => ops.infoApp(options, target).pipe(provide)),
    exec: (options: ExecAppOptions) =>
      authorizeService({ kind: "handle", handle, target }).pipe(
        Effect.andThen(() => ops.execApp(options, target)),
        Effect.tap((result) =>
          !result.stderr
            ? Effect.void
            : Effect.gen(function* () {
                const redaction = yield* RedactionService;
                const payload = createPayloadRedactor(yield* redaction.payloadValues());
                const bytes = payload.write(new TextEncoder().encode(result.stderr));
                const text = new TextDecoder().decode(Buffer.concat([bytes, payload.flush()]));
                yield* Renderer.pipe(Effect.flatMap((renderer) => renderer.output.stderr(text)));
              }),
        ),
        provide,
      ),
    tooling: (id: string, options: ToolingOptions = {}) =>
      ops.runTooling({ name: id, cwd: root, ...options }, target).pipe(
        Effect.map(({ tool, service, exitCode, stdout, stderr, started, parked }) => ({
          tool,
          service,
          exitCode,
          ...(stdout === undefined ? {} : { stdout }),
          ...(stderr === undefined ? {} : { stderr }),
          ...(started === undefined ? {} : { started }),
          ...(parked === undefined ? {} : { parked }),
        })),
        provide,
      ),
    logs: (options?: LogsAppOptions) => provideRuntimeStream(ops.logsApp(options, target), runtime),
    pull: (options?: PullAppOptions) =>
      remotes
        .select((snapshot) => ops.appPull(options, snapshot, confirmRemoteSyncWithInteraction))
        .pipe(provide),
    push: (options?: PushAppOptions) =>
      remotes
        .select((snapshot) => ops.appPush(options, snapshot, confirmRemoteSyncWithInteraction))
        .pipe(provide),
    share: (options?: ShareAppOptions) => ops.appShare(options, target).pipe(provide),
    shareList: () => ops.appShareList({ cwd: root }, target).pipe(provide),
    shareStop: (options: ShareStopAppOptions) => ops.appShareStop({ cwd: root, ...options }).pipe(provide),
    remote: {
      list: () => remotes.read((snapshot) => ops.appRemoteList({}, snapshot)).pipe(provide),
      add: (options: AppRemoteMutationOptions) =>
        remotes.edit(ops.appRemoteAdd({ cwd: root, ...options })).pipe(provide),
      remove: (options: AppRemoteRemoveOptions) =>
        remotes.edit(ops.appRemoteRemove({ cwd: root, ...options })).pipe(provide),
      test: (options?: AppRemoteTestOptions) =>
        remotes.select((snapshot) => ops.appRemoteTest(options, snapshot)).pipe(provide),
      setup: (options?: AppRemoteSetupOptions) =>
        remotes.select((snapshot) => ops.appRemoteSetup(options, snapshot)).pipe(provide),
      env: {
        list: (options?: AppRemoteTestOptions) =>
          remotes.select((snapshot) => ops.appRemoteEnvList(options, snapshot)).pipe(provide),
      },
    },
    storage: {
      list: Effect.fn("App.storage.list")(() => ops.listAppStorage(target).pipe(provide)),
      prune: (options?: PruneStorageOptions) =>
        lifecycle.serialize(ops.pruneAppStorage(options, target).pipe(provide)),
      reset: Effect.fn("App.storage.reset")(function* (options: ResetStorageOptions) {
        const current = yield* lifecycle.current;
        if (current !== undefined)
          return yield* ops.resetAppStorage(options, target, { scope: current }).pipe(provide);
        return yield* withStagedScope(lifecycle, (scope) =>
          Effect.gen(function* () {
            const beforeStart = yield* Effect.cached(lifecycle.activate(scope));
            return yield* ops
              .resetAppStorage(options, target, { scope, resume: { scope, beforeStart } }, { beforeStart })
              .pipe(provide);
          }),
        );
      }, lifecycle.serialize),
    },
    config: {
      lint: (options?: { readonly cwd?: string }) =>
        ops.appConfigLint({ ...options, cwd: options?.cwd ?? root }).pipe(provide),
    },
    events: {
      subscribe: (name?: string) =>
        Stream.unwrap(
          EventService.pipe(
            Effect.map((events) => events.subscribe(name ?? "*")),
            provide,
          ),
        ),
    },
  } satisfies Omit<App, symbol>;
  const handle: App = implementation as typeof implementation & App;
  return handle;
};

// Each retained app-tier open binds this constructor once. The table is the
// per-open identity, independent of scope, services and App IDs.
const bindIssuedApp =
  (scope: Scope.Scope, issued: IssuedApps) =>
  (
    ...[target, runtime, ops, lifecycle, handleScope]: [...Parameters<typeof makeAppHandle>, Scope.Closeable]
  ): App => {
    const app = makeAppHandle(target, runtime, ops, lifecycle);
    // Resolution and the deferred operations import can outlive the open.
    // Preserve ordinary App behavior without issuing a late handle.
    if (scope.state._tag !== "Closed" && handleScope.state._tag !== "Closed") {
      issued.set(app, { target, snapshot: { ...target }, lifecycle, handleScope });
    }
    return app;
  };

type IssuedProof = ReturnType<typeof import("../testing/issued-exec.ts").makeIssuedProof>;

/** Internal core composition. The ordinary path never loads the private proof or its owner. */
export function composeIssuedExec(): {
  readonly bind: (scope: Scope.Scope) => ReturnType<typeof bindIssuedApp>;
};
export function composeIssuedExec(root: AbsolutePath): Effect.Effect<IssuedProof>;
export function composeIssuedExec(root?: AbsolutePath) {
  if (root === undefined) return { bind: (scope: Scope.Scope) => bindIssuedApp(scope, new WeakMap()) };
  return Effect.promise(async () => {
    const { makeIssuedProof } = await import("../testing/issued-exec.ts");
    return makeIssuedProof(root, bindIssuedApp);
  });
}
