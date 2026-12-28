import { describe, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { ServiceStartError } from "@lando/sdk/errors";
import { type AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ExecResult } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Stream } from "effect";

import {
  type LiveAppLifecycle,
  type LiveProviderApi,
  acquireLiveApp,
  acquireRefusedApp,
  acquireTempAppRoot,
  defaultLiveAppLifecycle,
  execUntil,
  writeFixture,
} from "./live-app-scope.ts";

const plan = {
  id: "scopetest" as unknown as AppId,
  name: "Scope Test",
  slug: "scopetest",
  root: "/tmp/scopetest" as AppPlan["root"],
  provider: "lando" as AppPlan["provider"],
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: "2026-05-28T00:00:00Z", source: "test", runtime: 4 },
  extensions: {},
} as unknown as AppPlan;

interface LifecycleCalls {
  readonly order: string[];
  readonly downOptions: Array<{ readonly volumes?: boolean | undefined }>;
}

const fakeLifecycle = (
  calls: LifecycleCalls,
  overrides: {
    readonly clear?: Effect.Effect<void, string>;
    readonly up?: Effect.Effect<void, string>;
    readonly down?: Effect.Effect<void, string>;
    readonly results?: ReadonlyArray<ExecResult>;
  } = {},
): LiveAppLifecycle => {
  let execIndex = 0;
  return {
    clearPreviousRun: () =>
      Effect.sync(() => {
        calls.order.push("clear");
      }).pipe(Effect.flatMap(() => overrides.clear ?? Effect.void)),
    bringUp: () =>
      Effect.sync(() => {
        calls.order.push("up");
      }).pipe(Effect.flatMap(() => overrides.up ?? Effect.void)),
    bringDown: (_plan, _api, options) =>
      Effect.sync(() => {
        calls.order.push("down");
        calls.downOptions.push(options);
      }).pipe(Effect.flatMap(() => overrides.down ?? Effect.void)),
    exec: () =>
      Effect.sync(() => {
        const results = overrides.results ?? [];
        const result = results[Math.min(execIndex, results.length - 1)];
        execIndex += 1;
        if (result === undefined) throw new Error("no fake exec result configured");
        return result;
      }),
  };
};

const noCalls = (): LifecycleCalls => ({ order: [], downOptions: [] });

const okResult = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

describe("live-app-scope: temp app root", () => {
  test("creates the app root inside the scope and removes it when the scope closes", async () => {
    let captured = "";
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* acquireTempAppRoot("lando-scope-unit-");
          captured = root;
          const info = yield* Effect.promise(() => stat(root));
          expect(info.isDirectory()).toBe(true);
        }),
      ),
    );

    expect(captured).not.toBe("");
    await expect(stat(captured)).rejects.toThrow();
  });

  test("writes a fixture with parent directories and a daemon-readable mode", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* acquireTempAppRoot("lando-scope-unit-");
          const written = yield* writeFixture(root, "config/my.cnf", "[mysqld]\nmax_connections = 314\n");
          expect(written).toBe(join(root, "config/my.cnf"));
          const contents = yield* Effect.promise(() => readFile(written, "utf8"));
          expect(contents).toBe("[mysqld]\nmax_connections = 314\n");
          const info = yield* Effect.promise(() => stat(written));
          // The daemon runs as a non-root uid and reads the file through a bind mount.
          expect(info.mode & 0o004).toBe(0o004);
        }),
      ),
    );
  });
});

describe("live-app-scope: app lifecycle", () => {
  test("does not start an app when clearing the previous run fails", async () => {
    const calls = noCalls();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        acquireLiveApp({
          plan,
          socketPath: "/tmp/fake.sock",
          lifecycle: fakeLifecycle(calls, { clear: Effect.fail("volume busy") }),
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.order).toEqual(["clear"]);
  });
  test("brings the app down with its volumes when the scope closes", async () => {
    const calls = noCalls();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* acquireLiveApp({ plan, socketPath: "/tmp/fake.sock", lifecycle: fakeLifecycle(calls) });
          expect(calls.order).toEqual(["clear", "up"]);
        }),
      ),
    );

    expect(calls.order).toEqual(["clear", "up", "down"]);
    expect(calls.downOptions).toEqual([{ volumes: true }]);
  });

  test("brings the app down even when the body fails", async () => {
    const calls = noCalls();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          yield* acquireLiveApp({ plan, socketPath: "/tmp/fake.sock", lifecycle: fakeLifecycle(calls) });
          return yield* Effect.fail("body blew up");
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.order).toEqual(["clear", "up", "down"]);
  });

  test("brings the app down with its volumes when bring-up fails partway", async () => {
    const calls = noCalls();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        acquireLiveApp({
          plan,
          socketPath: "/tmp/fake.sock",
          lifecycle: fakeLifecycle(calls, { up: Effect.fail("no runtime") }),
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBe("no runtime");
    }
    expect(calls.order).toEqual(["clear", "up", "down"]);
    expect(calls.downOptions).toEqual([{ volumes: true }]);
  });

  test("keeps the bring-up error primary when teardown after a failed bring-up also fails", async () => {
    const calls = noCalls();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        acquireLiveApp({
          plan,
          socketPath: "/tmp/fake.sock",
          lifecycle: fakeLifecycle(calls, {
            up: Effect.fail("no runtime"),
            down: Effect.fail("volume busy"),
          }),
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBe("no runtime");
      expect(Cause.pretty(exit.cause).indexOf("no runtime")).toBeLessThan(
        Cause.pretty(exit.cause).indexOf("volume busy"),
      );
    }
    expect(calls.order).toEqual(["clear", "up", "down"]);
    expect(calls.downOptions).toEqual([{ volumes: true }]);
  });

  test("brings the app down with its volumes when bring-up is interrupted", async () => {
    const calls = noCalls();
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const bringingUp = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            acquireLiveApp({
              plan,
              socketPath: "/tmp/fake.sock",
              lifecycle: fakeLifecycle(calls, {
                up: Deferred.succeed(bringingUp, undefined).pipe(Effect.andThen(Effect.never)),
              }),
            }),
          ),
        );
        yield* Deferred.await(bringingUp);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.order).toEqual(["clear", "up", "down"]);
    expect(calls.downOptions).toEqual([{ volumes: true }]);
  });

  test("surfaces a teardown failure instead of swallowing it", async () => {
    const calls = noCalls();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        acquireLiveApp({
          plan,
          socketPath: "/tmp/fake.sock",
          lifecycle: fakeLifecycle(calls, { down: Effect.fail("volume busy") }),
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.order).toEqual(["clear", "up", "down"]);
  });
});

describe("live-app-scope: a service that refuses its settings", () => {
  const refused = (calls: LifecycleCalls, bringUp: Effect.Effect<void, unknown>): LiveAppLifecycle => ({
    ...fakeLifecycle(calls),
    bringUp: () =>
      Effect.andThen(
        Effect.sync(() => calls.order.push("up")),
        bringUp,
      ),
    diagnose: () => Effect.succeed("state=exited exitCode=1\nunknown variable 'nope=5'"),
  });
  const acquire = (lifecycle: LiveAppLifecycle) =>
    Effect.runPromiseExit(
      Effect.scoped(
        acquireRefusedApp({
          plan,
          socketPath: "/tmp/fake.sock",
          service: "db",
          refusal: "unknown variable 'nope=5'",
          lifecycle,
        }),
      ),
    );

  test.each([
    ["after the start succeeded", Effect.void],
    [
      "quickly enough to fail the start",
      Effect.fail(
        new ServiceStartError({
          providerId: "lando",
          operation: "bringUp.start",
          service: "db",
          message: "container did not reach running state",
          remediation: "Fix the reported error.",
        }),
      ),
    ],
  ])("accepts a service that exits %s, and brings the app down with its volumes", async (_when, bringUp) => {
    const calls = noCalls();
    const exit = await acquire(refused(calls, bringUp));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.order).toEqual(["clear", "up", "down"]);
    expect(calls.downOptions).toEqual([{ volumes: true }]);
  });

  test("still fails when the app could not be started for another reason", async () => {
    const calls = noCalls();
    const exit = await acquire(refused(calls, Effect.fail("no runtime")));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.order).toEqual(["clear", "up", "down"]);
  });
});

describe("live-app-scope: clearing a previous run", () => {
  test("force-removes the previous run's containers, then its volumes, tolerating ones already gone", async () => {
    // Given a plan with one service and one store, and a daemon that no longer has the volume.
    const withResources = {
      ...plan,
      services: { web: { name: "web" } },
      stores: [{ name: "scopetest-data", scope: "app", kind: "data" }],
    } as unknown as AppPlan;
    const requests: string[] = [];
    const api = {
      request: (input: { readonly method: string; readonly path: string }) => {
        requests.push(`${input.method} ${input.path}`);
        return Effect.succeed({ status: input.path.startsWith("/volumes/") ? 404 : 204, body: "" });
      },
    } as unknown as LiveProviderApi;

    // When the default lifecycle clears the previous run.
    await Effect.runPromise(defaultLiveAppLifecycle.clearPreviousRun(withResources, api));

    // Then a running container is removed with force before its volume is deleted.
    expect(requests).toEqual([
      `DELETE /containers/${serviceContainerName(withResources, "web")}?force=true`,
      "DELETE /volumes/scopetest-data",
    ]);
  });
});

describe("live-app-scope: daemon polling", () => {
  test("appends container diagnostics before releasing a failed app", async () => {
    const calls = noCalls();
    const lifecycle: LiveAppLifecycle = {
      ...fakeLifecycle(calls),
      exec: () => Effect.fail(new Error("container not running")),
      diagnose: () =>
        Effect.sync(() => {
          calls.order.push("diagnose");
          return "state=exited exitCode=1\nboom";
        }),
    };
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* acquireLiveApp({ plan, socketPath: "/tmp/fake.sock", lifecycle });
          return yield* execUntil({
            app,
            service: "db",
            command: ["true"],
            accept: () => false,
            timeoutMs: 50,
            intervalMs: 10,
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const message = Exit.isFailure(exit) ? String(exit.cause) : "";
    expect(message).toContain("Last observation:");
    expect(message).toContain("container not running");
    expect(message).toContain("state=exited exitCode=1");
    expect(message).toContain("boom");
    expect(calls.order).toEqual(["clear", "up", "diagnose", "down"]);
  });

  test("default diagnostics inspect container state and tail the last 50 log lines", async () => {
    const requests: string[] = [];
    const api: LiveProviderApi = {
      info: Effect.succeed({}),
      ping: Effect.void,
      request: (input) => {
        requests.push(input.path);
        return Effect.succeed({
          status: 200,
          body: JSON.stringify({
            State: { Status: "exited", ExitCode: 137, OOMKilled: true, Error: "killed" },
          }),
        });
      },
      stream: (input) => {
        requests.push(input.path);
        return Stream.make(new TextEncoder().encode("boom\nlast line\n"));
      },
    };
    const withService = makeAppPlanFixture({
      id: plan.id,
      name: plan.name,
      slug: plan.slug,
      root: plan.root,
      provider: plan.provider,
      services: {
        [ServiceName.make("db")]: makeServicePlanFixture({
          name: ServiceName.make("db"),
          type: "mongodb",
          provider: ProviderId.make("lando"),
          artifact: { kind: "ref", ref: "mongo:7" },
        }),
      },
    });
    const diagnose = defaultLiveAppLifecycle.diagnose;
    if (diagnose === undefined) throw new Error("default diagnostics missing");
    const text = await Effect.runPromise(diagnose(withService, api, ServiceName.make("db")));
    expect(text).toContain('state=exited exitCode=137 OOMKilled=true error="killed"');
    expect(text).toContain("boom\nlast line");
    const container = serviceContainerName(withService, "db");
    expect(requests).toEqual([
      `/containers/${container}/json`,
      `/containers/${container}/logs?stdout=true&stderr=true&follow=false&timestamps=true&tail=50`,
    ]);
  });

  test("returns the first accepted result", async () => {
    const calls = noCalls();
    const lifecycle = fakeLifecycle(calls, {
      results: [okResult("still booting"), okResult("314")],
    });

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* acquireLiveApp({ plan, socketPath: "/tmp/fake.sock", lifecycle });
          return yield* execUntil({
            app,
            service: "db",
            command: ["true"],
            accept: (candidate) => candidate.stdout.trim() === "314",
            timeoutMs: 5_000,
            intervalMs: 1,
          });
        }),
      ),
    );

    expect(result.stdout.trim()).toBe("314");
  });

  test("fails with the last observed output once the deadline passes", async () => {
    const calls = noCalls();
    const lifecycle = fakeLifecycle(calls, { results: [okResult("151")] });

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* acquireLiveApp({ plan, socketPath: "/tmp/fake.sock", lifecycle });
          return yield* execUntil({
            app,
            service: "db",
            command: ["true"],
            accept: (candidate) => candidate.stdout.trim() === "314",
            timeoutMs: 20,
            intervalMs: 1,
          });
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    const message = Exit.isFailure(exit) ? String(exit.cause) : "";
    expect(message).toContain("151");
  });
});
