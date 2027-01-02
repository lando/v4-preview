import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { AbsolutePath } from "@lando/core/schema";
import { AppPlanner, RuntimeProvider, RuntimeProviderRegistry } from "@lando/core/services";
import { EventDispatchControl } from "@lando/engine/services/event-service";
import {
  makeExecutableAppPlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { Effect, Layer, Stream } from "effect";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";

test("app open holds the installation across one retained planner and two independent dispatches", async () => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-open-"))));
  try {
    const userDataRoot = AbsolutePath.make(join(root, "data"));
    const calls: string[] = [];
    const record = <A>(name: string, value: A) =>
      Effect.sync(() => {
        calls.push(name);
        return value;
      });
    const plan = makeExecutableAppPlanFixture({ root });
    const provider = RuntimeProvider.of({
      ...makeTestRuntimeProvider(),
      execStream: (target, spec) => {
        calls.push(`exec:${target.service}:${spec.command.join(" ")}`);
        return Stream.make({ exitCode: 0 });
      },
    });
    const registry = makeTestRuntimeProviderRegistry({
      select: () => record("select", provider),
      readAppliedPlanStrict: () => record("read", undefined),
    });
    const uninstall = Effect.scoped(holdExclusiveLandoUse(userDataRoot));
    const checkHeld = Effect.gen(function* () {
      expect(yield* Effect.result(uninstall)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "LandoInUseError", reason: "command-running" },
      });
    });
    const planner = AppPlanner.of({ plan: () => record("plan", plan) });
    const plannerLayer = Layer.effect(
      AppPlanner,
      Effect.acquireRelease(Effect.andThen(checkHeld, record("acquire", planner)), () =>
        Effect.andThen(checkHeld, record("release", undefined)),
      ),
    );
    let installs = 0;
    const subscribers = EventDispatchControl.layer({
      install: () =>
        Effect.sync(() => {
          installs++;
        }),
    });
    const open = openLandoRuntime({
      bootstrap: "app",
      config: { userDataRoot },
      plugins: {
        policy: "bundled-only",
        layers: [subscribers, plannerLayer, Layer.succeed(RuntimeProviderRegistry, registry)],
      },
    }).pipe(
      Effect.provideService(CliInvocation, { ...processInvocationContext(), cwd: root, env: { HOME: root } }),
    );

    const refused = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* holdExclusiveLandoUse(userDataRoot);
          return yield* Effect.result(open);
        }),
      ),
    );
    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "LandoInUseError", reason: "uninstall-running" },
    });
    expect(calls).toEqual([]);
    expect(installs).toBe(0);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* open;
          expect(yield* runtime.run(AppPlanner)).toBe(planner);
          expect(yield* Effect.flip(runtime.app({ id: "unknown" }))).toMatchObject({
            _tag: "AppResolveError",
            reason: "unknown-id",
          });
          expect(calls).toEqual(["acquire"]);
          const app = yield* runtime.app({ landofile: { name: "myapp" }, root });
          expect(calls).toEqual(["acquire", "plan"]);
          for (const arg of ["first", "second"]) {
            expect((yield* app.exec({ command: [arg] })).exitCode).toBe(0);
          }
        }),
      ),
    );
    expect(calls).toEqual([
      "acquire",
      "plan",
      "select",
      "read",
      "exec:web:first",
      "select",
      "read",
      "exec:web:second",
      "release",
    ]);
    expect(installs).toBe(1);
    await Effect.runPromise(uninstall);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
