import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import { failureOutcomeFromCause, orDieWithRole } from "@lando/sdk/command-result";
import { EventError, ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { BuildOrchestrator, type RuntimeProviderShape, ScratchAppService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import * as Plugins from "../../src/plugins/registry.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as Planner from "../../src/services/planner.ts";
import * as Tooling from "../../src/services/tooling-engine.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { withStartupFixture } from "./startup-fixture.ts";

setDefaultTimeout(30_000);

const planner = Planner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Plugins.layerWith({ user: false, app: false }), FileSystem.layer, pathsServiceLayer()),
  ),
  Layer.orDie,
);

const eventRuntime = Layer.mergeAll(
  RedactionService.layer,
  Tooling.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
);

const landofile = `name: source
provider: test
router: { enabled: false }
services:
  web:
    type: compose
    image: alpine:3.22
    home: false
    tls: { cert: false }
`;

const inspect: RuntimeProviderShape["inspect"] = ({ app, service }) =>
  Effect.succeed({
    app,
    service,
    status: "running",
    providerId: ProviderId.make("test"),
    publications: { status: "unknown" },
    containerId: `${app}-${service}`,
  });

const acquire = (keepOnFailure = false) =>
  Effect.flatMap(ScratchAppService, (scratch) =>
    scratch.acquire({ source: { kind: "fork" }, isolate: "baked", detached: true, keepOnFailure }),
  );

test("scratch fork and cwd mount resolve against captured defaults without a RuntimeCwd override", async () => {
  await withStartupFixture(
    { inspect },
    async (f) => {
      await writeFile(join(f.sourceRoot, ".lando.yml"), landofile);
      await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (scratch) =>
          scratch.acquire({
            source: { kind: "fork", path: "./source" },
            isolate: "baked",
            cwdMountTarget: "/caller",
            detached: true,
          }),
        ).pipe(
          Effect.scoped,
          Effect.provide(f.layer),
          Effect.provideService(HostExecutionDefaults, { cwd: f.root, env: {}, platform: process.platform }),
        ),
      );
      const primary = Object.values(f.applied[0]?.services ?? {})[0];
      expect(primary?.mounts).toContainEqual(expect.objectContaining({ source: f.root, target: "/caller" }));
    },
    { planner, runtimeCwd: false },
  );
});

test("scratch runs pre-start on verified storage before apply and post-start with the scratch identity", async () => {
  const calls: string[] = [];
  let storageVerified: Effect.Effect<boolean> = Effect.succeed(false);
  await withStartupFixture(
    {
      apply: (plan, options) =>
        Effect.sync(() => calls.push(`apply:${plan.id}`)).pipe(
          Effect.andThen(TestRuntimeProvider.apply(plan, options)),
        ),
      inspect,
      runEphemeralService: ({ app, plan }, spec) =>
        Stream.fromEffect(
          storageVerified.pipe(
            Effect.map((verified) => {
              expect(verified).toBe(true);
              expect(existsSync(join(plan.root, "..", "plan.bin"))).toBe(true);
              expect(spec.command.join(" ")).toContain("echo from-pre-start");
              calls.push(`one-off:${app}`);
              return { exitCode: 0 };
            }),
          ),
        ),
      execStream: ({ app, service }, spec) =>
        Stream.suspend(() => {
          calls.push(`exec:${app}:${service}:${spec.command.join(" ")}`);
          return Stream.make({ exitCode: 0 });
        }),
    },
    async ({ sourceRoot, layer, readMarker }) => {
      storageVerified = readMarker.pipe(Effect.map((marker) => marker !== undefined));
      const builder = Layer.succeed(BuildOrchestrator, {
        build: (plan) => Effect.succeed({ plan, artifacts: new Map() }),
        buildApp: () => Effect.void,
      });
      await writeFile(
        join(sourceRoot, ".lando.yml"),
        `${landofile}events:
  pre-start: [{ cmd: echo from-pre-start, service: web, ephemeral: true }]
  post-start:
    - cmd: echo from-post-start
      service: web
`,
      );
      const handle = await Effect.runPromise(
        acquire().pipe(
          Effect.scoped,
          Effect.provide(layer.pipe(Layer.provideMerge(builder))),
          Effect.provide(eventRuntime),
        ),
      );
      expect(calls).toEqual([
        `one-off:${handle.id}`,
        `apply:${handle.id}`,
        expect.stringContaining(`exec:${handle.id}:web:`),
      ]);
      expect(calls[2]).toContain("echo from-post-start");
    },
    { planner, strictStorage: true },
  );
});

test.each([false, true])(
  "post-start failure retains the event error and honors keep-on-failure=%s",
  async (keep) => {
    const rollbackCommands: string[] = [];
    await withStartupFixture(
      {
        inspect,
        execStream: (_target, spec) =>
          Stream.suspend(() => {
            const command = spec.command.join(" ");
            const fails = command.includes("exit 23");
            if (!fails) rollbackCommands.push(command);
            return Stream.make({ exitCode: fails ? 23 : 0 });
          }),
      },
      async (f) => {
        await writeFile(
          join(f.sourceRoot, ".lando.yml"),
          `${landofile}events:
  post-start: [{ cmd: exit 23, service: web }]
  pre-stop: [{ cmd: echo rollback, service: web }]
`,
        );
        const result = await Effect.runPromise(
          acquire(keep).pipe(
            Effect.result,
            Effect.scoped,
            Effect.provide(f.layer),
            Effect.provide(eventRuntime),
          ),
        );
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "ScratchAppError",
            operation: "start",
            cause: { _tag: "LandofileEventStepFailedError", event: "post-start", exitCode: 23 },
          },
        });
        expect(f.entries.size).toBe(keep ? 1 : 0);
        expect(f.destroyed).toHaveLength(keep ? 0 : 1);
        expect(rollbackCommands).toEqual(keep ? [] : [expect.stringContaining("echo rollback")]);
        expect(f.events.some(({ _tag }) => _tag === "post-scratch-start")).toBe(false);
        if (keep && result._tag === "Failure") expect(result.failure).toHaveProperty("scratchId");
      },
      { planner, strictStorage: true },
    );
  },
);

const teardownLandofile = `${landofile}events:
  pre-destroy: [{ cmd: echo backup, service: web }]
  pre-stop: [{ cmd: echo stop-hook, service: web }]
`;

test.each(["explicit", "gc", "foreign", "pre-marker"] as const)(
  "scratch teardown runs container hooks only on verified storage (%s)",
  async (reason) => {
    const timeline: string[] = [];
    await withStartupFixture(
      {
        inspect,
        execStream: (_target, spec) =>
          Stream.suspend(() => {
            const command = spec.command.join(" ");
            timeline.push(command.includes("backup") ? "backup" : "stop-hook");
            return Stream.make({ exitCode: command.includes("backup") ? 17 : 0 });
          }),
      },
      async (f) => {
        await writeFile(join(f.sourceRoot, ".lando.yml"), teardownLandofile);
        const run = <A, E>(effect: Effect.Effect<A, E, ScratchAppService>) =>
          Effect.runPromise(effect.pipe(Effect.provide(f.layer), Effect.provide(eventRuntime)));
        const handle = await run(Effect.scoped(acquire()));
        if (reason === "gc") {
          f.entries.delete(handle.id);
          const report = await run(
            Effect.flatMap(ScratchAppService, (scratch) => scratch.gc({ prune: true })),
          );
          expect(report.reaped).toEqual([handle.id]);
        } else {
          if (reason === "foreign") f.replaceStorage();
          if (reason === "pre-marker") f.makeReceiptPreMarker(handle.id);
          await run(Effect.flatMap(ScratchAppService, (scratch) => scratch.destroy(handle.id)));
        }
        if (reason === "foreign" || reason === "pre-marker") {
          expect(timeline).toEqual(["post-stop"]);
          expect(f.nativeCalls).toEqual([]);
          expect(f.events).toContainEqual(
            expect.objectContaining({ _tag: "message.warn", code: "LANDO_ENGINE_RECORDS_FORGOTTEN" }),
          );
          expect(f.entries.size).toBe(0);
          return;
        }
        expect(timeline).toEqual(["backup", "stop-hook", "post-stop"]);
        expect(f.destroyed).toEqual([handle.id]);
        expect(f.entries.size).toBe(0);
        expect(f.events).toContainEqual(
          expect.objectContaining({
            _tag: "message.warn",
            code: "LANDO_EVENT_STEP_FAILED",
            context: expect.objectContaining({ event: "pre-destroy", app: handle.id }),
          }),
        );
      },
      {
        planner,
        strictStorage: true,
        onEvent: ({ _tag }) => {
          if (_tag === "post-stop") timeline.push("post-stop");
        },
      },
    );
  },
);

test.each([
  ["success", undefined, ["backup", "stop-hook"]],
  [
    "ordinary failure",
    new EventError({ event: "fixture", message: "Body failed.", remediation: "Retry." }),
    ["backup", "stop-hook"],
  ],
  ["policy denial", new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." }), []],
  [
    "session closure",
    new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a session." }),
    [],
  ],
] as const)("owned scope cleanup after %s", async (_label, failure, expectedHooks) => {
  const calls: string[] = [];
  await withStartupFixture(
    {
      inspect,
      execStream: (_target, spec) =>
        Stream.suspend(() => {
          calls.push(spec.command.join(" ").includes("backup") ? "backup" : "stop-hook");
          return Stream.make({ exitCode: 0 });
        }),
    },
    async (f) => {
      await writeFile(join(f.sourceRoot, ".lando.yml"), teardownLandofile);
      let id: string | undefined;
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const scratch = yield* ScratchAppService;
          const handle = yield* scratch.acquire({
            source: { kind: "fork" },
            isolate: "baked",
            detached: false,
          });
          id = handle.id;
          expect(f.entries.has(handle.id)).toBe(true);
          expect(existsSync(join(f.root, "scratch", id))).toBe(true);
          if (failure) return yield* Effect.fail(failure);
        }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provide(eventRuntime)),
      );
      if (!id) throw new Error("Scratch acquisition failed");
      if (failure) {
        if (Exit.isSuccess(exit)) throw new Error("Expected body failure");
        expect(exit.cause.reasons).toHaveLength(1);
        expect(Cause.squash(exit.cause)).toBe(failure);
      } else expect(Exit.isSuccess(exit)).toBe(true);
      expect(calls).toEqual([...expectedHooks]);
      expect(f.destroyed).toEqual([id]);
      expect(f.entries.size).toBe(0);
      expect(existsSync(join(f.root, "scratch", id))).toBe(false);
      expect(f.events).toContainEqual(
        expect.objectContaining({
          _tag: "post-scratch-destroy",
          reason: "scope-close",
          app: expect.objectContaining({ id }),
        }),
      );
    },
    { planner },
  );
});

test.each([false, true])(
  "a hook defect is reported after cleanup with a final notification failure=%s",
  async (failNotification) => {
    const eventFailure = new EventError({
      event: "post-scratch-destroy",
      message: "Subscriber failed after removal",
      remediation: "Repair the scratch destroy subscriber.",
    });
    await withStartupFixture(
      { inspect, execStream: () => Stream.fromEffect(Effect.die("unexpected provider defect")) },
      async (f) => {
        await writeFile(
          join(f.sourceRoot, ".lando.yml"),
          `${landofile}events:
  pre-destroy: [{ cmd: echo backup, service: web }]
  pre-stop: [{ cmd: echo stop, service: web }]
`,
        );
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const handle = yield* Effect.scoped(acquire());
            const scratch = yield* ScratchAppService;
            return yield* Effect.exit(scratch.destroy(handle.id));
          }).pipe(Effect.provide(f.layer), Effect.provide(eventRuntime)),
        );
        if (Exit.isSuccess(result)) throw new Error("Expected the hook defect to surface.");
        expect(Cause.pretty(result.cause)).toContain("pre-destroy crashed");
        expect(Cause.pretty(result.cause)).toContain("pre-stop crashed");
        if (failNotification)
          expect(result.cause.reasons).toContainEqual(
            expect.objectContaining({
              _tag: "Fail",
              error: expect.objectContaining({ _tag: "ScratchAppError", cause: eventFailure }),
            }),
          );
        expect(f.destroyed).toHaveLength(1);
        expect(f.entries.size).toBe(0);
        expect(f.events.at(-1)).toMatchObject({ _tag: "post-scratch-destroy" });
      },
      { planner, ...(failNotification ? { eventFailure } : {}) },
    );
  },
);

test("scratch teardown preserves the elected denial and masks a crashing release", async () => {
  const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." });
  const commands: string[] = [];
  await withStartupFixture(
    { inspect },
    async (f) => {
      await writeFile(
        join(f.sourceRoot, ".lando.yml"),
        `${landofile}events:
  pre-destroy: [{ lando: "app:info" }]
  pre-stop: [{ lando: "app:logs" }]
`,
      );
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const handle = yield* Effect.scoped(acquire());
          const scratch = yield* ScratchAppService;
          yield* scratch.destroy(handle.id);
        }).pipe(
          Effect.provideService(EventCommandExecutor, {
            run: ({ command }) => {
              commands.push(command);
              return Effect.scoped(
                Effect.acquireRelease(Effect.void, () =>
                  Effect.fail(new Error("private release detail")).pipe(orDieWithRole("cleanup")),
                ).pipe(Effect.andThen(Effect.fail(denied))),
              );
            },
          }),
          Effect.provide(f.layer),
          Effect.provide(eventRuntime),
        ),
      );
      expect(commands).toEqual(["app:info"]);
      if (Exit.isSuccess(exit)) throw new Error("Expected refusal");
      const outcome = failureOutcomeFromCause(exit.cause);
      expect(outcome.error).toBe(denied);
      expect(outcome.additionalErrors).toMatchObject([{ role: "cleanup" }]);
      expect(Cause.pretty(exit.cause)).toContain("pre-destroy crashed");
      expect(Cause.pretty(exit.cause)).not.toContain("private release detail");
      expect(f.destroyed).toHaveLength(1);
      expect(f.entries.size).toBe(0);
      expect(f.events.at(-1)).toMatchObject({ _tag: "post-scratch-destroy" });
    },
    { planner },
  );
});

test("implicit cleanup interrupts a hung hook even inside an uninterruptible finalizer", async () => {
  const entered = Deferred.makeUnsafe<void>();
  await withStartupFixture(
    {
      inspect,
      execStream: () =>
        Stream.fromEffect(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))),
    },
    async (f) => {
      await writeFile(
        join(f.sourceRoot, ".lando.yml"),
        `${landofile}events:
  pre-stop: [{ cmd: echo cleanup, service: web }]
`,
      );
      const handle = await Effect.runPromise(
        acquire().pipe(Effect.scoped, Effect.provide(f.layer), Effect.provide(eventRuntime)),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const scratch = yield* ScratchAppService;
          const fiber = yield* Effect.forkChild(
            scratch.destroy(handle.id, { reason: "poweroff" }).pipe(Effect.uninterruptible),
          );
          yield* Deferred.await(entered);
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(f.layer), Effect.provide(eventRuntime), Effect.provide(TestClock.layer())),
      );
      expect(f.destroyed).toEqual([handle.id]);
      expect(f.entries.size).toBe(0);
      expect(f.events).toContainEqual(
        expect.objectContaining({
          _tag: "message.warn",
          code: "LANDO_SCRATCH_TEARDOWN_STEP_TIMEOUT",
          context: { scratch: handle.id, event: "pre-stop" },
        }),
      );
    },
    { planner },
  );
});
