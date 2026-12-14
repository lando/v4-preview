import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OperationDiscovery } from "@lando/landofile/operation-discovery";
import { provenanceOf, withAppRootProvenance } from "@lando/landofile/provenance";
import { RedactionService } from "@lando/redaction/service";
import { ScratchAppError, ServiceExecError } from "@lando/sdk/errors";
import { type AppPlan, type LoadScopedLandofile, ProviderId } from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  type CommandSpec,
  GlobalAppService,
  LandofileService,
  PluginRegistry,
  ProcessRunner,
  type RuntimeProviderShape,
  ShellRunner,
} from "@lando/sdk/services";
import { DateTime, Effect, Layer, Stream } from "effect";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { execApp } from "../../src/operations/exec.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { scratchRuntime } from "../../src/scratch-app/service.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as Planner from "../../src/services/planner.ts";
import * as Tooling from "../../src/services/tooling-engine.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { failureOf } from "../subsystems/healthcheck/support.ts";
import { withStartupFixture } from "./startup-fixture.ts";

const planner = Planner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Plugins.layerWith({ user: false, app: false }), FileSystem.layer, pathsServiceLayer()),
  ),
  Layer.orDie,
);

const supplied = (
  root: string,
  options: { readonly unsupported?: boolean; readonly commandHook?: boolean } = {},
) =>
  compileTestLandofile(
    {
      name: "supplied",
      provider: "test",
      agentEnv: false,
      services: {
        web: {
          type: "compose",
          image: "alpine:3.22",
          home: false,
          ...(options.unsupported ? { deploy: { resources: { limits: { memory: 1_000_000 } } } } : {}),
        },
      },
      tooling: {
        probe: { service: "web", cmd: "echo supplied-task" },
        finished: { service: "web", cmd: "echo after-probe" },
        plain: { service: "web", cmd: "echo plain", whenStopped: "park" },
      },
      events: {
        "pre-probe": [{ service: "web", cmd: "echo before-probe" }],
        "post-probe": [options.commandHook ? { command: "app:finished" } : { task: "finished" }],
      },
    },
    root,
  ).pipe(Effect.orDie);

// Exercise the private preparation seam using an existing registry summary. No config source is public.
const acquire = (
  prepare: Parameters<Effect.Success<typeof scratchRuntime>["acquirePrepared"]>[0]["prepare"],
) =>
  Effect.gen(function* () {
    const { service, acquirePrepared } = yield* scratchRuntime;
    const started = yield* acquirePrepared({ name: "prepared", summary: { kind: "fork" }, prepare });
    return { service, ...started };
  });

const invocation = Layer.mergeAll(
  Layer.succeed(LandofileService, { discover: Effect.die("Unexpected Landofile discovery") }),
  Layer.succeed(ProcessRunner, {
    run: () => Effect.die("Unexpected host command"),
    stream: () => Stream.die("Unexpected host command"),
    streamWithExit: () => Stream.die("Unexpected host command"),
  }),
  Tooling.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
);

const running = (target: Parameters<RuntimeProviderShape["inspect"]>[0]) =>
  Effect.succeed({
    app: target.app,
    service: target.service,
    providerId: ProviderId.make("test"),
    status: "running" as const,
    publications: { status: "unknown" as const },
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
  });

test.each([false, true])(
  "retained scratch runs from the supplied load and reaps it (copied file=%s)",
  async (copied) => {
    const calls: CommandSpec[] = [];
    await withStartupFixture(
      {
        inspect: running,
        execStream: (_target, spec) => {
          calls.push(spec);
          return Stream.make({ exitCode: 0 });
        },
      },
      async (f) => {
        let loaded: LoadScopedLandofile | undefined;
        const checked: AppPlan[] = [];
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const { handle, target, service } = yield* acquire(({ root }) =>
              Effect.gen(function* () {
                if (copied)
                  yield* Effect.promise(() =>
                    writeFile(join(root, ".lando.yml"), "name: other\nagentEnv: true\n"),
                  );
                loaded = yield* supplied(root, { commandHook: copied });
                return {
                  landofile: loaded,
                  admitPlan: (plan) =>
                    Effect.sync(() => {
                      checked.push(plan);
                    }),
                };
              }),
            );
            expect(loaded).toBe(target.landofile);
            expect(provenanceOf(target.landofile)?.appRoot).toBe(target.root);
            expect(target.app).toBe(handle.app);
            expect(target.plan.root).toBe(handle.app.root);
            expect(handle.id).toBe(target.plan.id);
            expect(checked[0]).toBe(target.plan);
            expect(checked).toHaveLength(2);
            expect(f.entries.get(handle.id)?.status).toBe("running");
            const listed = yield* service.list();
            expect(listed[0]?.source).toEqual({ kind: "fork" });
            expect(JSON.stringify(listed)).not.toContain("supplied-task");
            expect((yield* execApp({ command: ["echo", "first"] }, target)).exitCode).toBe(0);
            const runtime =
              yield* Effect.context<Effect.Services<ReturnType<typeof runEventToolingCommand>>>();
            const task = yield* runTooling({ name: "probe" }, target).pipe(
              Effect.provideService(EventCommandExecutor, {
                run: (request) => {
                  const finished = effectiveToolingForPlan(target.plan)?.finished;
                  if (
                    request.command !== "app:finished" ||
                    finished === undefined ||
                    request.plan !== target.plan
                  )
                    return Effect.die("Unexpected hook target");
                  return runEventToolingCommand({
                    plan: target.plan,
                    name: "finished",
                    task: finished,
                    input: {
                      _tag: "NamedMaps",
                      flags: request.flags,
                      args: request.args,
                      passthroughArgv: request.argv,
                    },
                  }).pipe(Effect.provide(runtime));
                },
              }),
            );
            expect(task.exitCode).toBe(0);
            expect(calls[0]?.command).toEqual(["echo", "first"]);
            expect(calls.slice(1).map((call) => call.command.join(" "))).toEqual([
              expect.stringContaining("before-probe"),
              expect.stringContaining("supplied-task"),
              expect.stringContaining("after-probe"),
            ]);
            for (const call of calls) expect(call.env?.AI_AGENT).toBeUndefined();
            return handle;
          }).pipe(
            Effect.provideService(OperationDiscovery, {
              cwd: f.sourceRoot,
              resolver: { resolve: () => Promise.reject(new Error("Unexpected root discovery")) },
            }),
            Effect.provideService(HostExecutionDefaults, {
              cwd: f.sourceRoot,
              env: { AI_AGENT: "codex" },
              platform: "linux",
            }),
            Effect.scoped,
            Effect.provide(invocation),
            Effect.provide(f.dependencies),
          ),
        );
        expect(f.applied.map((plan) => String(plan.id))).toEqual([result.id]);
        expect(f.destroyed).toEqual([result.id]);
        expect(f.entries.size).toBe(0);
        expect(existsSync(dirname(result.app.root))).toBe(false);
        expect(existsSync(f.sourceRoot)).toBe(true);
      },
      { planner },
    );
  },
);

test.each([
  "wrong root",
  "wrong provenance",
  "capability",
  "desired plan",
  "runtime plan",
  "registration",
] as const)("prepared acquisition rolls back a refusal at %s", async (at) => {
  const refusal = new ScratchAppError({
    operation: "acquire",
    message: "Refused fixture",
    remediation: "Check the fixture.",
  });
  let ready = false;
  await withStartupFixture(
    {
      inspect: running,
      ensureReady: Effect.sync(() => {
        ready = true;
      }),
    },
    async (f) => {
      let managed = "";
      let checks = 0;
      const exit = await Effect.runPromiseExit(
        acquire(({ root }) =>
          Effect.gen(function* () {
            managed = root;
            const landofile = yield* supplied(at === "wrong root" ? f.sourceRoot : root, {
              unsupported: at === "capability",
            });
            return {
              landofile:
                at === "wrong provenance" ? withAppRootProvenance(landofile, f.sourceRoot) : landofile,
              admitPlan: () =>
                Effect.suspend(() => {
                  checks++;
                  return at === (checks === 1 ? "desired plan" : "runtime plan")
                    ? Effect.fail(refusal)
                    : Effect.void;
                }),
            };
          }),
        ).pipe(Effect.scoped, Effect.provide(f.dependencies)),
      );
      if (at === "wrong root" || at === "wrong provenance")
        expect(failureOf(exit)).toMatchObject({ _tag: "ScratchAppError", operation: "materialize" });
      else if (at === "capability")
        expect(failureOf(exit)).toMatchObject({
          _tag: "ScratchAppError",
          cause: { _tag: "CapabilityError", key: "deploy.resources" },
        });
      else expect(failureOf(exit)).toBe(refusal);
      expect(ready).toBe(at === "runtime plan" || at === "registration");
      expect(f.applied).toHaveLength(at === "registration" ? 1 : 0);
      expect(f.destroyed).toHaveLength(ready ? 1 : 0);
      expect(f.entries.size).toBe(0);
      expect(managed).not.toBe("");
      expect(existsSync(dirname(managed))).toBe(false);
      expect(existsSync(f.sourceRoot)).toBe(true);
    },
    { planner, registration: at === "registration" ? Effect.fail(refusal) : Effect.void },
  );
});

test("stopped retained scratch tooling preserves the exec refusal without activation", async () => {
  let stopped = false;
  const calls = { replans: 0, discoveries: 0, inspected: 0, refusedExecs: 0 };
  const refusal = new ServiceExecError({
    providerId: "test",
    operation: "exec",
    service: "web",
    message: "Service web is not running.",
    details: { containerState: "exited" },
    remediation: "Reacquire the scratch environment.",
  });
  await withStartupFixture(
    {
      inspect: (target) =>
        running(target).pipe(
          Effect.map((info) => {
            if (!stopped) return info;
            calls.inspected++;
            return { ...info, status: "exited" as const };
          }),
        ),
      execStream: () =>
        Stream.suspend(() => {
          if (!stopped) return Stream.make({ exitCode: 0 });
          calls.refusedExecs++;
          return Stream.fail(refusal);
        }),
    },
    async (f) => {
      const handle = await Effect.runPromise(
        Effect.gen(function* () {
          const { handle, target } = yield* acquire(({ root }) =>
            supplied(root).pipe(Effect.map((landofile) => ({ landofile, admitPlan: () => Effect.void }))),
          );
          expect(f.applied).toHaveLength(1);
          stopped = true;
          // All activation services are present, as in a full runtime, but must remain unused.
          const exit = yield* runTooling({ name: "plain" }, target).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(BuildOrchestrator, {}),
                Layer.mock(GlobalAppService, { id: "global" }),
                Layer.mock(PluginRegistry, {}),
                Layer.mock(ShellRunner, {}),
                RedactionService.layer,
              ),
            ),
            Effect.provideService(AppPlanner, {
              plan: () =>
                Effect.suspend(() => {
                  calls.replans++;
                  return Effect.die("Unexpected replan");
                }),
            }),
            Effect.provideService(LandofileService, {
              discover: Effect.suspend(() => {
                calls.discoveries++;
                return Effect.die("Unexpected discovery");
              }),
            }),
            Effect.provideService(OperationDiscovery, {
              cwd: f.sourceRoot,
              resolver: {
                resolve: () => {
                  calls.discoveries++;
                  return Promise.reject(new Error("Unexpected root discovery"));
                },
              },
            }),
            Effect.exit,
          );
          expect({ applies: f.applied.length, ...calls }).toEqual({
            applies: 1,
            replans: 0,
            discoveries: 0,
            inspected: 0,
            refusedExecs: 1,
          });
          expect(failureOf(exit)).toBe(refusal);
          return handle;
        }).pipe(Effect.scoped, Effect.provide(invocation), Effect.provide(f.dependencies)),
      );
      expect(f.destroyed).toEqual([handle.id]);
      expect(f.entries.size).toBe(0);
      expect(existsSync(dirname(handle.app.root))).toBe(false);
    },
    { planner },
  );
});
