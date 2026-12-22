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
import { LogSourceId, ServiceName } from "@lando/sdk/schema";
import { createPayloadRedactor } from "@lando/sdk/secrets";
import type { BuildOrchestrator, LogChunk, RouterService, ShellRunner } from "@lando/sdk/services";
import { type EnvironmentValueResolver, EventService, Renderer } from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import type { Context } from "effect";
import { DateTime, Effect, Stream } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import type { LogsAppLine } from "../operations/logs.ts";
import { requestedStopServices } from "../operations/stop-selection.ts";
import { provideRuntime } from "../runtime/observability.ts";
import type { AppLifecycle } from "./lifecycle.ts";
import type { AppOperations } from "./operations.ts";
import { confirmRemoteSyncWithInteraction } from "./remote-confirmation.ts";

const toLogChunk = (line: LogsAppLine): LogChunk => ({
  service: ServiceName.make(line.service),
  stream: line.stream,
  line: line.line,
  ...(line.source === undefined ? {} : { source: LogSourceId.make(line.source) }),
  ...(line.timestamp === undefined
    ? {}
    : { timestamp: DateTime.toDate(DateTime.makeUnsafe(line.timestamp)) }),
});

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
  const provide = <A, E, R>(program: Effect.Effect<A, E, R>) => provideRuntime(program, runtime);
  const stageReplacement = Effect.fnUntraced(function* () {
    const current = yield* lifecycle.current;
    const resumeScope = current ?? (yield* lifecycle.stageFresh);
    const scope = yield* lifecycle.stageFresh;
    return {
      managed: {
        scope,
        onStopped: lifecycle.replaceCurrent(scope),
        resume: {
          scope: resumeScope,
          beforeStart: current === undefined ? lifecycle.replaceCurrent(resumeScope) : Effect.void,
        },
      },
      discardUnused: lifecycle
        .discardStaged(scope)
        .pipe(Effect.andThen(lifecycle.discardStaged(resumeScope))),
    };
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
          .startApp(options, target, undefined, { beforeStart: lifecycle.closeCurrent })
          .pipe(provide);
      }
      // Fork and attach the discard in one uninterruptible region: an interrupt
      // landing between them would orphan the staged scope under the handle scope.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* lifecycle.stageFresh;
          return yield* restore(
            ops
              .startApp(
                options,
                target,
                { scope },
                {
                  beforeStart: lifecycle.replaceCurrent(scope),
                },
              )
              .pipe(provide),
          ).pipe(Effect.onError(() => lifecycle.discardStaged(scope)));
        }),
      );
    }, lifecycle.serialize),
    // A selected stop leaves the managed scope open: running siblings still hold its workers and sessions.
    stop: (options?: StopAppOptions) =>
      lifecycle.serialize(
        ops
          .stopApp(
            options,
            target,
            requestedStopServices(options) === undefined ? lifecycle.closeCurrent : undefined,
          )
          .pipe(provide),
      ),
    restart: Effect.fn("App.restart")(function* (options?: RestartAppOptions) {
      if (options?.services !== undefined && options.services.length > 0) {
        return yield* ops.restartApp(options, target).pipe(provide);
      }
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { managed, discardUnused } = yield* stageReplacement();
          return yield* restore(ops.restartApp(options, target, managed).pipe(provide)).pipe(
            Effect.ensuring(discardUnused),
          );
        }),
      );
    }, lifecycle.serialize),
    rebuild: Effect.fn("App.rebuild")(function* (options?: RebuildAppOptions) {
      if (options?.services !== undefined && options.services.length > 0) {
        // A worker a selected rebuild starts belongs to the handle's current managed scope.
        // Fork and record in one uninterruptible region so an interrupt between
        // them cannot orphan the staged scope.
        const scope = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const current = yield* lifecycle.current;
            const staged = current ?? (yield* lifecycle.stageFresh);
            if (current === undefined) yield* lifecycle.replaceCurrent(staged);
            return staged;
          }),
        );
        return yield* ops.rebuildApp(options, target, { scope }).pipe(provide);
      }
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { managed, discardUnused } = yield* stageReplacement();
          return yield* restore(ops.rebuildApp(options, target, managed).pipe(provide)).pipe(
            Effect.ensuring(discardUnused),
          );
        }),
      );
    }, lifecycle.serialize),
    destroy: (options?: DestroyAppOptions) =>
      lifecycle.serialize(ops.destroyApp(options, target, lifecycle.closeCurrent).pipe(provide)),
    info: Effect.fn("App.info")((options?: InfoAppOptions) => ops.infoApp(options, target).pipe(provide)),
    exec: (options: ExecAppOptions) =>
      ops.execApp(options, target).pipe(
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
    tooling: (id: string, options?: ToolingOptions) =>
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
    logs: (options?: LogsAppOptions) =>
      Stream.unwrap(
        ops.logsApp(options, target).pipe(
          Effect.map((result) => Stream.fromIterable(result.lines.map(toLogChunk))),
          provide,
        ),
      ),
    pull: (options?: PullAppOptions) =>
      ops.appPull(options, target, confirmRemoteSyncWithInteraction).pipe(provide),
    push: (options?: PushAppOptions) =>
      ops.appPush(options, target, confirmRemoteSyncWithInteraction).pipe(provide),
    share: (options?: ShareAppOptions) => ops.appShare(options, target).pipe(provide),
    shareList: () => ops.appShareList({ cwd: root }, target).pipe(provide),
    shareStop: (options: ShareStopAppOptions) => ops.appShareStop({ cwd: root, ...options }).pipe(provide),
    remote: {
      list: () => ops.appRemoteList({ cwd: root }).pipe(provide),
      add: (options: AppRemoteMutationOptions) => ops.appRemoteAdd({ cwd: root, ...options }).pipe(provide),
      remove: (options: AppRemoteRemoveOptions) =>
        ops.appRemoteRemove({ cwd: root, ...options }).pipe(provide),
      test: (options?: AppRemoteTestOptions) => ops.appRemoteTest({ cwd: root, ...options }).pipe(provide),
      setup: (options?: AppRemoteSetupOptions) => ops.appRemoteSetup({ cwd: root, ...options }).pipe(provide),
      env: {
        list: (options?: AppRemoteTestOptions) =>
          ops.appRemoteEnvList({ cwd: root, ...options }).pipe(provide),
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
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const scope = yield* lifecycle.stageFresh;
            const beforeStart = yield* Effect.cached(lifecycle.replaceCurrent(scope));
            return yield* restore(
              ops
                .resetAppStorage(options, target, { scope, resume: { scope, beforeStart } }, { beforeStart })
                .pipe(provide),
            ).pipe(Effect.ensuring(lifecycle.discardStaged(scope)));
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
  return implementation as typeof implementation & App;
};
