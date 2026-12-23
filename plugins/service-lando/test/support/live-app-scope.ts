import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { serviceContainerName } from "@lando/container-runtime/plan";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, exec, logs, makePodmanApiClient, pullImage } from "@lando/provider-lando";
import { type AppPlan, ServiceName } from "@lando/sdk/schema";
import type { ExecResult } from "@lando/sdk/services";
import { Clock, Duration, Effect, Schema, type Scope, Stream } from "effect";

/**
 * Podman API client handle shared by every lifecycle call for one live app.
 */
export type LiveProviderApi = ReturnType<typeof makePodmanApiClient>;

export interface BringDownOptions {
  readonly volumes?: boolean | undefined;
}

/**
 * The provider calls a live test needs, narrowed to what the scope owns so a
 * unit test can substitute fakes without a container runtime.
 */
export interface LiveAppLifecycle {
  readonly clearPreviousRun: (plan: AppPlan, api: LiveProviderApi) => Effect.Effect<void, unknown>;
  readonly bringUp: (plan: AppPlan, api: LiveProviderApi) => Effect.Effect<void, unknown>;
  readonly bringDown: (
    plan: AppPlan,
    api: LiveProviderApi,
    options: BringDownOptions,
  ) => Effect.Effect<void, unknown>;
  readonly exec: (
    plan: AppPlan,
    api: LiveProviderApi,
    service: ServiceName,
    command: ReadonlyArray<string>,
  ) => Effect.Effect<ExecResult, unknown>;
  readonly diagnose?: (plan: AppPlan, api: LiveProviderApi, service: ServiceName) => Effect.Effect<string>;
}

export interface LiveApp {
  readonly plan: AppPlan;
  readonly api: LiveProviderApi;
  readonly exec: (service: string, command: ReadonlyArray<string>) => Effect.Effect<ExecResult, unknown>;
  readonly diagnose?: (service: string) => Effect.Effect<string>;
}

export const defaultLiveAppLifecycle: LiveAppLifecycle = {
  clearPreviousRun: Effect.fn("LiveAppLifecycle.clearPreviousRun")(function* (plan, api) {
    const request = api.request;
    if (request === undefined)
      return yield* Effect.fail(new Error("Live app cleanup requires a provider API request client."));
    const targets = [
      ...Object.values(plan.services).map((service) => ({
        // The engine API takes the query in the path; a running leftover needs force.
        path: `/containers/${encodeURIComponent(serviceContainerName(plan, service.name))}?force=true` as const,
      })),
      ...plan.stores.map((store) => ({ path: `/volumes/${encodeURIComponent(store.name)}` as const })),
    ];
    for (const target of targets) {
      const response = yield* request({ method: "DELETE", ...target });
      if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
        return yield* Effect.fail(
          new Error(
            `Unable to clear previous live app run: DELETE ${target.path} returned HTTP ${response.status}.`,
          ),
        );
      }
    }
  }),
  bringUp: (plan, api) => {
    const refs = [
      ...new Set(
        Object.values(plan.services).flatMap((service) =>
          service.artifact?.kind === "ref" ? [service.artifact.ref] : [],
        ),
      ),
    ];
    return Effect.asVoid(
      Effect.andThen(
        Effect.forEach(refs, (ref) => pullImage(api, ref, { policy: "missing" }), { discard: true }),
        bringUp(plan, { api }),
      ),
    );
  },
  bringDown: (plan, api, options) =>
    Effect.asVoid(
      // Volume deletion holds the physical-volume lock, which the runtime's StateStore provides.
      bringDown(plan, {
        api,
        ...(options.volumes === undefined ? {} : { volumes: options.volumes }),
      }).pipe(Effect.provide(makeTestStateStore().layer)),
    ),
  exec: (plan, api, service, command) =>
    exec(plan, { app: plan.id, service }, { command: [...command] }, { api }),
  diagnose: Effect.fn("LiveAppLifecycle.diagnose")(function* (plan, api, service) {
    const observation = yield* Effect.result(
      Effect.gen(function* () {
        const request = api.request;
        if (request === undefined)
          return yield* Effect.fail(new Error("Container inspect API is unavailable."));
        const response = yield* request({
          method: "GET",
          path: `/containers/${encodeURIComponent(serviceContainerName(plan, service))}/json`,
        });
        if (response.status !== 200)
          return yield* Effect.fail(new Error(`Container inspect returned HTTP ${response.status}.`));
        const raw: unknown = yield* Effect.try(() => JSON.parse(response.body));
        const container = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            State: Schema.Struct({
              Status: Schema.String,
              ExitCode: Schema.Number,
              OOMKilled: Schema.Boolean,
              Error: Schema.String,
            }),
          }),
        )(raw);
        const state = container.State;
        return `state=${state.Status} exitCode=${state.ExitCode} OOMKilled=${state.OOMKilled} error=${JSON.stringify(state.Error)}`;
      }),
    );
    const tail = yield* Effect.result(
      Stream.runCollect(logs(plan, { app: plan.id, service }, { follow: false, tail: 50 }, { api })),
    );
    return [
      observation._tag === "Success"
        ? observation.success
        : `Container inspect failed: ${String(observation.failure)}`,
      tail._tag === "Success"
        ? tail.success.map((chunk) => chunk.line).join("\n")
        : `Container logs failed: ${String(tail.failure)}`,
    ].join("\n");
  }),
};

/**
 * A temporary app root owned by the scope. Bind-mount sources have to exist on
 * disk before the provider starts a container, and they have to outlive it, so
 * the directory is released only after everything acquired later is gone.
 */
export const acquireTempAppRoot = (prefix: string): Effect.Effect<string, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), prefix))),
    (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
  );

/**
 * Writes a config fixture under the app root. The mode is explicit because a
 * daemon reads these through a read-only bind as its own non-root account, and
 * MySQL additionally ignores a world-writable config file.
 */
export const writeFixture = (
  appRoot: string,
  relativePath: string,
  contents: string,
): Effect.Effect<string> =>
  Effect.promise(async () => {
    const target = join(appRoot, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, "utf8");
    await chmod(target, 0o644);
    return target;
  });

/**
 * Starts an app and hands back an exec handle. Teardown is registered before
 * bring-up starts, so it runs on every exit path after that point: a failing
 * assertion, and a bring-up that fails partway after creating containers or
 * named volumes. It takes the named volumes with it: a leftover data volume
 * both blocks the next run that reuses the store and makes a database skip
 * initialization, which would let a later run pass on stale state, and a
 * volume from a failed bring-up under a random temp app root is never
 * reclaimed by a later run's clear step. Bringing down an app that was never
 * created is a no-op success, so registering teardown this early is safe when
 * bring-up fails before creating anything.
 *
 * A teardown failure is a defect rather than a swallowed warning, so a live
 * test can never leave provider resources behind quietly; the original
 * bring-up or body failure remains the primary error.
 */
export const acquireLiveApp = (args: {
  readonly plan: AppPlan;
  readonly socketPath: string;
  readonly lifecycle?: LiveAppLifecycle;
}): Effect.Effect<LiveApp, unknown, Scope.Scope> => {
  const lifecycle = args.lifecycle ?? defaultLiveAppLifecycle;
  const diagnose = lifecycle.diagnose;
  const api = makePodmanApiClient(args.socketPath);
  const app: LiveApp = {
    plan: args.plan,
    api,
    exec: (service, command) => lifecycle.exec(args.plan, api, ServiceName.make(service), command),
    ...(diagnose === undefined
      ? {}
      : {
          diagnose: (service: string) => diagnose(args.plan, api, ServiceName.make(service)),
        }),
  };
  return Effect.gen(function* () {
    yield* lifecycle.clearPreviousRun(args.plan, api);
    // Register teardown before bring-up, not as its release step: an
    // acquireRelease release never registers when acquisition fails, which is
    // exactly the partial bring-up that leaves volumes behind.
    yield* Effect.addFinalizer(() => Effect.orDie(lifecycle.bringDown(args.plan, api, { volumes: true })));
    yield* lifecycle.bringUp(args.plan, api);
    return app;
  });
};

/**
 * Polls one command inside a running service until `accept` holds. A daemon
 * that is still initializing answers with an error or an empty value first, so
 * the loop tolerates failures until the deadline and then reports the last
 * thing the daemon actually said.
 */
export const execUntil = Effect.fnUntraced(function* (args: {
  readonly app: LiveApp;
  readonly service: string;
  readonly command: ReadonlyArray<string>;
  readonly accept: (result: ExecResult) => boolean;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Effect.fn.Return<ExecResult, Error> {
  const interval = Duration.millis(args.intervalMs ?? 2_000);
  const deadline = (yield* Clock.currentTimeMillis) + args.timeoutMs;
  let last = "<never ran>";
  while ((yield* Clock.currentTimeMillis) < deadline) {
    const attempt = yield* Effect.result(args.app.exec(args.service, args.command));
    if (attempt._tag === "Success") {
      if (args.accept(attempt.success)) return attempt.success;
      last = `exit ${attempt.success.exitCode} stdout=${JSON.stringify(attempt.success.stdout)} stderr=${JSON.stringify(attempt.success.stderr)}`;
    } else {
      last = String(attempt.failure);
    }
    yield* Effect.sleep(interval);
  }
  const diagnostics = args.app.diagnose === undefined ? "" : `\n${yield* args.app.diagnose(args.service)}`;
  return yield* Effect.fail(
    new Error(
      `Service ${args.service} never satisfied \`${args.command.join(" ")}\` within ${args.timeoutMs}ms. Last observation: ${last}${diagnostics}`,
    ),
  );
});
