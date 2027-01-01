import { expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { containerHostConfigFragment } from "@lando/container-runtime/plan";
import * as DataMoverLive from "@lando/data-mover/service";
import { OperationDiscovery } from "@lando/landofile/operation-discovery";
import { provenanceOf, withAppRootProvenance } from "@lando/landofile/provenance";
import { RedactionService } from "@lando/redaction/service";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import {
  DataTransferError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  ScratchAppError,
  ServiceExecError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type LoadScopedLandofile,
  PortablePath,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  type CommandSpec,
  DataMover,
  GlobalAppService,
  LandofileService,
  PluginRegistry,
  PrivilegeService,
  ProcessRunner,
  RuntimeCwd,
  type RuntimeProviderShape,
  type ScratchSource,
  ShellRunner,
} from "@lando/sdk/services";
import { makeTestPrivilegeService } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, DateTime, Deferred, Effect, Fiber, Layer, Result, Stream } from "effect";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { execApp } from "../../src/operations/exec.ts";
import { infoApp } from "../../src/operations/info.ts";
import { runTooling } from "../../src/operations/tooling.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { admitScratchConfigSource, pinScratchConfigWorkspace } from "../../src/scratch-app/config-source.ts";
import { scratchPathsFor } from "../../src/scratch-app/identity.ts";
import { ScratchRegistry } from "../../src/scratch-app/registry.ts";
import { scratchRuntime } from "../../src/scratch-app/service.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as Planner from "../../src/services/planner.ts";
import * as Tooling from "../../src/services/tooling-engine.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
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
      agentEnv: { enabled: false },
      services: {
        web: {
          type: "compose",
          image: "alpine:3.22",
          home: false,
          ...(options.unsupported ? { deploy: { resources: { limits: { memory: 1_000_000 } } } } : {}),
        },
      },
      tooling: {
        probe: { service: "web", cmd: "echo supplied-task {{ app.name }} {{ app.slug }}" },
        finished: { service: "web", cmd: "echo after-probe {{ app.name }} {{ app.slug }}" },
        plain: { service: "web", cmd: "echo plain", whenStopped: "park" },
      },
      events: {
        "pre-probe": [{ service: "web", cmd: "echo before-probe {{ app.name }} {{ app.slug }}" }],
        "post-probe": [options.commandHook ? { lando: "app:finished" } : { task: "finished" }],
        "pre-finished": [{ service: "web", cmd: "echo nested-hook {{ app.name }} {{ app.slug }}" }],
      },
    },
    root,
  ).pipe(Effect.orDie);

// The fixture exercises the private config preparation seam, not public acquisition.
const acquire = (
  prepare: Parameters<Effect.Success<typeof scratchRuntime>["acquirePrepared"]>[0]["prepare"],
  summary: Extract<ScratchSource, { kind: "config" }> = {
    kind: "config",
    sourceRootIdentity: `sha256:${"a".repeat(64)}`,
    configDigest: `sha256:${"b".repeat(64)}`,
  },
) =>
  Effect.gen(function* () {
    const { service, acquirePrepared } = yield* scratchRuntime;
    const started = yield* acquirePrepared({ name: "prepared", summary, prepare });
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

const replaceManagedRoot = (f: Parameters<Parameters<typeof withStartupFixture>[1]>[0]) => {
  const [entry] = f.entries.values();
  if (!entry || !/^scratch-prepared-[a-f0-9]{6}$/.test(entry.id)) throw new Error("Expected fixture scratch");
  const { root, instanceRoot } = scratchPathsFor(join(f.root, "scratch"), entry.id);
  expect(entry.rootPath).toBe(root);
  renameSync(root, join(instanceRoot, "original"));
  mkdirSync(root);
  return root;
};

// The default fixture has no build orchestrator.
const admissionStages = [
  "desired plan",
  "pre-start",
  "preview",
  "built plan",
  "runtime plan",
  "before prepare",
  "after prepare",
  "provider plan",
  "post-start",
] as const;

test.each(["added", "changed", "removed"] as const)(
  "retained scratch runs from the supplied load and reaps it (copied file %s)",
  async (mutation) => {
    const copied = mutation !== "added";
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
                    writeFile(join(root, ".lando.yml"), "name: other\nagentEnv:\n  enabled: true\n"),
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
            expect(target.landofile.document.name).toBe("supplied");
            expect(provenanceOf(target.landofile)?.appRoot).toBe(target.root);
            expect(target.app).toBe(handle.app);
            expect(target.plan.root).toBe(handle.app.root);
            expect(handle.id).toBe(target.plan.id);
            expect(checked[0]).toBe(target.plan);
            expect(checked).toHaveLength(admissionStages.length);
            expect(checked[admissionStages.indexOf("provider plan")]).toBe(f.applied[0]);
            expect(f.entries.get(handle.id)?.status).toBe("running");
            const listed = yield* service.list();
            expect(listed[0]?.source.kind).toBe("config");
            expect(JSON.stringify(listed)).not.toContain("supplied-task");
            expect((yield* execApp({ command: ["echo", "first"] }, target)).exitCode).toBe(0);
            const runtime =
              yield* Effect.context<Effect.Services<ReturnType<typeof runEventToolingCommand>>>();
            const runProbe = runTooling({ name: "probe" }, target).pipe(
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
            const copiedFile = join(target.root, ".lando.yml");
            expect(existsSync(copiedFile)).toBe(copied);
            expect((yield* runProbe).exitCode).toBe(0);
            // A second invocation must not discover a new, changed, or vanished Landofile.
            if (mutation === "removed") {
              yield* Effect.promise(() => rm(copiedFile));
            } else {
              yield* Effect.promise(() =>
                writeFile(
                  copiedFile,
                  "name: replacement\nagentEnv:\n  enabled: true\ntooling:\n  probe: {service: web, cmd: echo replacement-task}\n",
                ),
              );
            }
            expect(existsSync(copiedFile)).toBe(mutation !== "removed");
            expect((yield* runProbe).exitCode).toBe(0);
            expect(loaded).toBe(target.landofile);
            expect(target.landofile.document.name).toBe("supplied");
            expect(calls[0]?.command).toEqual(["echo", "first"]);
            const identity = `${handle.id} ${handle.id}`;
            const expected = [
              expect.stringContaining(`before-probe ${identity}`),
              expect.stringContaining(`supplied-task ${identity}`),
              ...(copied ? [expect.stringContaining(`nested-hook ${identity}`)] : []),
              expect.stringContaining(`after-probe ${identity}`),
            ];
            expect(calls.slice(1).map((call) => call.command.join(" "))).toEqual([...expected, ...expected]);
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

test.each([
  "wrong root",
  "wrong provenance",
  "capability",
  ...admissionStages,
  "final root replacement",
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
                  const stage = admissionStages[checks++];
                  if (at === "final root replacement" && stage === "provider plan") replaceManagedRoot(f);
                  return at === stage ? Effect.fail(refusal) : Effect.void;
                }),
            };
          }),
        ).pipe(Effect.scoped, Effect.provide(f.dependencies)),
      );
      const postApply = at === "post-start" || at === "registration";
      expect(f.applied).toHaveLength(postApply ? 1 : 0);
      if (at === "wrong root" || at === "wrong provenance")
        expect(failureOf(exit)).toMatchObject({ _tag: "ScratchAppError", operation: "materialize" });
      else if (at === "capability")
        expect(failureOf(exit)).toMatchObject({
          _tag: "ScratchAppError",
          cause: { _tag: "CapabilityError", key: "deploy.resources" },
        });
      else if (at === "final root replacement")
        expect(failureOf(exit)).toMatchObject({
          _tag: "ScratchAppError",
          operation: "start",
          cause: { _tag: "ScratchAppError", message: expect.stringContaining("changed") },
        });
      else if (["before prepare", "after prepare", "provider plan"].includes(at))
        expect(failureOf(exit)).toMatchObject({
          _tag: "ScratchAppError",
          operation: "start",
          cause: refusal,
        });
      else expect(failureOf(exit)).toBe(refusal);
      expect(ready).toBe(!["wrong root", "wrong provenance", "capability", "desired plan"].includes(at));
      expect(f.destroyed).toHaveLength(postApply ? 1 : 0);
      if (!postApply) expect(f.nativeCalls).toEqual([]);
      expect(f.entries.size).toBe(0);
      expect(managed).not.toBe("");
      expect(existsSync(dirname(managed))).toBe(false);
      expect(existsSync(f.sourceRoot)).toBe(true);
    },
    { planner, registration: at === "registration" ? Effect.fail(refusal) : Effect.void },
  );
});

test.each([
  new ExecutionPolicyError({ message: "Mount refused.", remediation: "Check policy." }),
  new ExecutionSessionClosedError({ message: "Closed.", remediation: "Reopen." }),
])("config without a workspace propagates $_tag after mount preparation", async (refusal) => {
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      let prepared = false;
      let managed = "";
      const exit = await Effect.runPromiseExit(
        acquire(({ root }) =>
          Effect.gen(function* () {
            managed = root;
            return {
              landofile: yield* supplied(root),
              admitPlan: () => (prepared ? Effect.fail(refusal) : Effect.void),
            };
          }),
        ).pipe(
          Effect.provideService(HostMountPoints, {
            prepare: () =>
              Effect.sync(() => {
                prepared = true;
              }),
          }),
          Effect.scoped,
          Effect.provide(invocation),
          Effect.provide(f.dependencies),
        ),
      );
      expect(prepared).toBe(true);
      expect(f.applied).toHaveLength(0);
      expect(failureOf(exit)).toBe(refusal);
      expect(f.destroyed).toHaveLength(0);
      expect(f.nativeCalls).toEqual([]);
      expect(f.entries.size).toBe(0);
      expect(existsSync(dirname(managed))).toBe(false);
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
    },
    { planner },
  );
});

test("config admission uses a matching policy root without treating the path as authority", async () => {
  await withStartupFixture({ inspect: running }, async (f) => {
    const otherRoot = join(f.root, "another-workspace");
    const denied = await Effect.runPromiseExit(admitScratchConfigSource(f.sourceRoot, [otherRoot]));
    expect(failureOf(denied)).toMatchObject({ _tag: "ScratchAppError", operation: "acquire" });

    const relative = await Effect.runPromiseExit(admitScratchConfigSource("relative", [f.root]));
    expect(failureOf(relative)).toMatchObject({ _tag: "ScratchAppError", operation: "acquire" });

    await mkdir(otherRoot);
    const link = join(f.sourceRoot, "escape");
    await symlink(otherRoot, link, "dir");
    const escaped = await Effect.runPromiseExit(admitScratchConfigSource(link, [f.sourceRoot]));
    expect(failureOf(escaped)).toMatchObject({ _tag: "ScratchAppError", operation: "acquire" });

    const admitted = await Effect.runPromise(admitScratchConfigSource(f.sourceRoot, [otherRoot, f.root]));
    expect(admitted.root).toBe(f.sourceRoot);
    await Effect.runPromise(admitted.verify);
    expect(f.entries.size).toBe(0);
    expect(f.applied).toHaveLength(0);
  });
});

const configWire = {
  name: "supplied",
  provider: "test",
  router: { enabled: false },
  services: { web: { type: "compose", image: "alpine:3.22", home: false, tls: { cert: false } } },
};
const noMountAuthority = { allowAbsoluteMounts: false, mountRoots: [], allowSharedGlobalStorage: false };

// Use the live guarded copy, with all other services supplied by the confined fixture.
const configMover = (f: Parameters<Parameters<typeof withStartupFixture>[1]>[0]) =>
  DataMoverLive.layerWithPrivateFileAccess.pipe(
    Layer.provide(Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess)),
    Layer.provide(RedactionService.layer),
    Layer.provide(f.dependencies),
  );

test("config acquisition refuses a replaced managed root without an external workspace", async () => {
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      let managed = "";
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
          const { acquireConfig } = yield* scratchRuntime.pipe(Effect.provideService(DataMover, mover));
          return yield* acquireConfig(
            { name: "prepared", config: configWire, sourceRoot: f.sourceRoot },
            { ...noMountAuthority, sourceRoots: [f.sourceRoot] },
          );
        }).pipe(
          Effect.provideService(HostMountPoints, {
            prepare: () =>
              Effect.sync(() => {
                managed = replaceManagedRoot(f);
              }),
          }),
          Effect.provideService(HostExecutionDefaults, { cwd: f.sourceRoot, env: {}, platform: "linux" }),
          Effect.scoped,
          Effect.provide(invocation),
          Effect.provide(f.dependencies),
        ),
      );
      expect(managed).not.toBe("");
      expect(f.applied).toHaveLength(0);
      expect(failureOf(exit)).toMatchObject({
        _tag: "ScratchAppError",
        operation: "start",
        cause: { _tag: "ScratchAppError", message: expect.stringContaining("changed") },
      });
      expect(f.destroyed).toHaveLength(0);
      expect(f.nativeCalls).toEqual([]);
      expect(f.entries.size).toBe(0);
      expect(existsSync(dirname(managed))).toBe(false);
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
    },
    { planner },
  );
});

test("interrupting a retained config exec releases the workload before reaping scratch", async () => {
  const started = Deferred.makeUnsafe<string>();
  const finalizing = Deferred.makeUnsafe<string>();
  const allowRelease = Deferred.makeUnsafe<void>();
  await withStartupFixture(
    {
      inspect: running,
      execStream: ({ app, plan }) =>
        Stream.fromEffect(
          Effect.acquireUseRelease(
            Deferred.succeed(started, app),
            () => Effect.never,
            () =>
              Effect.gen(function* () {
                if (plan === undefined) return yield* Effect.die("Expected the retained config plan");
                const marker = join(plan.root, "provider-finalized.txt");
                yield* Effect.promise(() => writeFile(marker, "provider cleanup"));
                yield* Deferred.succeed(finalizing, marker);
                yield* Deferred.await(allowRelease);
              }),
          ),
        ),
    },
    async (f) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
          const run = Effect.gen(function* () {
            const { acquireConfig } = yield* scratchRuntime.pipe(Effect.provideService(DataMover, mover));
            const { target } = yield* acquireConfig(
              { name: "interrupt", config: configWire, sourceRoot: f.sourceRoot },
              { ...noMountAuthority, sourceRoots: [f.sourceRoot] },
            );
            yield* execApp({ command: ["echo", "parked"] }, target);
          }).pipe(Effect.scoped);
          const child = yield* Effect.forkChild(run);
          const { id, rootPath } = yield* Effect.gen(function* () {
            const id = yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"));
            const entry = f.entries.get(id);
            if (entry === undefined) throw new Error("Expected a registered scratch");
            expect(entry.status).toBe("running");
            yield* Effect.forkChild(Fiber.interrupt(child));
            const marker = yield* Deferred.await(finalizing).pipe(Effect.timeout("5 seconds"));
            expect(marker).toBe(join(entry.rootPath, "provider-finalized.txt"));
            expect(yield* Effect.promise(() => readFile(marker, "utf8"))).toBe("provider cleanup");
            expect(f.destroyed).toEqual([]);
            return { id, rootPath: entry.rootPath };
          }).pipe(Effect.ensuring(Deferred.succeed(allowRelease, undefined)));
          yield* Fiber.await(child);
          expect(f.destroyed).toEqual([id]);
          expect(f.entries.size).toBe(0);
          expect(existsSync(rootPath)).toBe(false);
          expect(existsSync(join(f.sourceRoot, "provider-finalized.txt"))).toBe(false);
        }).pipe(
          Effect.provide(invocation),
          Effect.provideService(RuntimeCwd, AbsolutePath.make(f.sourceRoot)),
          Effect.provide(f.dependencies),
          Effect.scoped,
        ),
      );
    },
    { planner },
  );
});

test.each([false, true])(
  "admitted config is copied, planned, started, used and cleaned up (copied file=%s)",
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
        if (!copied) await unlink(join(f.sourceRoot, ".lando.yml"));
        const invocationRoot = join(f.root, "invocation");
        await mkdir(invocationRoot);
        await writeFile(join(invocationRoot, "keep.txt"), "wrong workspace");
        await chmod(f.sourceRoot, 0o750);
        const modes: number[] = [];
        const recordMode = (path: string) =>
          Effect.promise(async () => modes.push((await stat(path)).mode & 0o777));
        const runtime = configMover(f);
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const mover = Context.get(yield* Layer.build(runtime), DataMover);
            const { acquireConfig, service } = yield* scratchRuntime.pipe(
              Effect.provideService(DataMover, {
                ...mover,
                transfer: (spec) =>
                  (spec.to._tag === "hostPath" ? recordMode(spec.to.path) : Effect.void).pipe(
                    Effect.andThen(mover.transfer(spec)),
                  ),
              }),
            );
            const wire = {
              ...configWire,
              tooling: { probe: { service: "web", cmd: "echo supplied-task" } },
              events: { "pre-probe": [{ service: "web", cmd: "echo supplied-hook" }] },
            };
            const { handle, target } = yield* acquireConfig(
              { name: "prepared", config: wire, sourceRoot: f.sourceRoot },
              {
                ...noMountAuthority,
                sourceRoots: [f.sourceRoot],
              },
            );
            const summary = f.entries.get(handle.id)?.source;
            expect(summary).toEqual({
              kind: "config",
              sourceRootIdentity: `sha256:${sha256Hex(f.sourceRoot)}`,
              configDigest: `sha256:${sha256Hex(canonicalJson(wire))}`,
            });
            expect((yield* service.list())[0]?.source).toEqual(summary);
            expect(JSON.stringify(summary)).not.toContain(f.sourceRoot);
            expect(JSON.stringify(summary)).not.toContain("supplied");
            expect(target.landofile.document.name).toBe("supplied");
            expect(target.root).not.toBe(f.sourceRoot);
            yield* recordMode(target.root);
            if (process.platform !== "win32") expect(modes).toEqual([0o700, 0o750]);
            expect(provenanceOf(target.landofile)?.appRoot).toBe(target.root);
            const bytes = yield* Effect.promise(() => readFile(join(target.root, "keep.txt"), "utf8"));
            expect(bytes).toBe("source survives");
            expect(existsSync(join(target.root, ".lando.yml"))).toBe(copied);
            expect((yield* execApp({ command: ["echo", "first"] }, target)).exitCode).toBe(0);
            expect((yield* runTooling({ name: "probe" }, target)).exitCode).toBe(0);
            expect(calls.map((call) => call.command.join(" "))).toEqual([
              "echo first",
              expect.stringContaining("supplied-hook"),
              expect.stringContaining("supplied-task"),
            ]);
            return handle;
          }).pipe(
            Effect.provideService(OperationDiscovery, {
              cwd: invocationRoot,
              resolver: {
                resolve: () => Promise.reject(new Error("Unexpected Landofile discovery")),
              },
            }),
            Effect.provideService(HostExecutionDefaults, { cwd: invocationRoot, env: {}, platform: "linux" }),
            Effect.scoped,
            Effect.provide(invocation),
            Effect.provideService(RuntimeCwd, AbsolutePath.make(invocationRoot)),
            Effect.provide(f.dependencies),
          ),
        );
        expect(f.applied.map((plan) => String(plan.id))).toEqual([result.id]);
        expect(f.destroyed).toEqual([result.id]);
        expect(f.entries.size).toBe(0);
        expect(existsSync(result.app.root)).toBe(false);
        expect(existsSync(join(f.sourceRoot, "keep.txt"))).toBe(true);
      },
      { planner },
    );
  },
);

test.each(["invalid wire", "denied source", "shared storage"] as const)(
  "config admission refuses %s before registry or copy",
  async (at) => {
    await withStartupFixture({ inspect: running }, async (f) => {
      let writes = 0;
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const registry = yield* ScratchRegistry;
          const { acquireConfig } = yield* scratchRuntime.pipe(
            Effect.provideService(ScratchRegistry, {
              ...registry,
              upsert: (...args) =>
                Effect.sync(() => {
                  writes++;
                }).pipe(Effect.andThen(registry.upsert(...args))),
            }),
          );
          yield* acquireConfig(
            {
              name: "prepared",
              config: at === "invalid wire" ? { ...configWire, unexpected: "private" } : configWire,
              sourceRoot: f.sourceRoot,
              shareGlobalStorage: at === "shared storage",
            },
            {
              ...noMountAuthority,
              sourceRoots: at === "denied source" ? [] : [AbsolutePath.make(f.root)],
              allowSharedGlobalStorage: at === "shared storage",
            },
          );
        }).pipe(Effect.scoped, Effect.provide(f.dependencies)),
      );
      // The fixture's DataMover dies on copy; an ordinary admission failure proves it was not reached.
      expect(failureOf(exit)).toMatchObject({ _tag: "ScratchAppError", operation: "acquire" });
      expect(writes).toBe(0);
      expect(f.events).toEqual([]);
      expect(f.entries.size).toBe(0);
      expect(f.applied).toEqual([]);
      expect(f.destroyed).toEqual([]);
      expect(existsSync(join(f.root, "scratch"))).toBe(false);
    });
  },
);

test("a config that sets no name is named after its scratch id, not Lando's folder", async () => {
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      const { name: _name, ...config } = configWire;
      await Effect.runPromise(
        Effect.gen(function* () {
          const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
          const { acquireConfig } = yield* scratchRuntime.pipe(Effect.provideService(DataMover, mover));
          const { handle, target } = yield* acquireConfig(
            { name: "prepared", config, sourceRoot: f.sourceRoot },
            { ...noMountAuthority, sourceRoots: [AbsolutePath.make(f.root)] },
          );
          expect(target.landofile.document.name).toBe(handle.id);
          expect(target.plan.name).toBe(handle.id);
          const info = yield* infoApp({ deep: true }, target);
          expect(info.app).toBe(handle.id);
        }).pipe(
          Effect.provideService(HostExecutionDefaults, { cwd: f.sourceRoot, env: {}, platform: "linux" }),
          Effect.scoped,
          Effect.provide(invocation),
          Effect.provide(f.dependencies),
        ),
      );
    },
    { planner },
  );
});

test("a config asks before it reads the environment", async () => {
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      const asked: unknown[] = [];
      const acquire = (approve: boolean) =>
        Effect.runPromiseExit(
          Effect.gen(function* () {
            const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
            const { acquireConfig } = yield* scratchRuntime.pipe(Effect.provideService(DataMover, mover));
            const web = { ...configWire.services.web, environment: { REGION: "{{ env.SCRATCH_REGION }}" } };
            yield* acquireConfig(
              { name: "prepared", config: { ...configWire, services: { web } }, sourceRoot: f.sourceRoot },
              { ...noMountAuthority, sourceRoots: [AbsolutePath.make(f.root)] },
            );
          }).pipe(
            Effect.provideService(HostExecutionDefaults, {
              cwd: f.sourceRoot,
              env: { SCRATCH_REGION: "north" },
              platform: "linux",
            }),
            Effect.scoped,
            Effect.provide(invocation),
            Effect.provide(
              projectApprovalLayer(undefined, ({ items }) => {
                asked.push(...items);
                return Effect.succeed(approve);
              }),
            ),
            Effect.provide(f.dependencies),
          ),
        );
      expect(failureOf(await acquire(false))).toMatchObject({
        _tag: "ScratchAppError",
        cause: { _tag: "HostApprovalRequiredError" },
      });
      expect(f.applied).toEqual([]);
      expect((await acquire(true))._tag).toBe("Success");
      const item = { kind: "environment", path: ["services", "web", "environment", "REGION"] };
      expect(asked).toMatchObject([item, item]);
    },
    { planner },
  );
});

test.each([
  "source only",
  "mount roots only",
  "mount grant without project approval",
  "independent mount and project grants",
  "built plan swap",
] as const)("config mounts require independent admission (%s)", async (at) => {
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      const runtime = configMover(f);
      const external = join(f.sourceRoot, "keep.txt");
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const mover = Context.get(yield* Layer.build(runtime), DataMover);
          const scratch = scratchRuntime.pipe(Effect.provideService(DataMover, mover));
          const { acquireConfig } = yield* at === "built plan swap"
            ? scratch.pipe(
                Effect.provideService(BuildOrchestrator, {
                  buildApp: () => Effect.die("Unexpected buildApp"),
                  build: (plan) =>
                    Effect.succeed({
                      ...plan,
                      services: Object.fromEntries(
                        Object.entries(plan.services).map(([key, service]) => [
                          key,
                          {
                            ...service,
                            mounts: service.mounts.map((mount) =>
                              mount.type === "bind" ? { ...mount, source: external } : mount,
                            ),
                          },
                        ]),
                      ),
                    }).pipe(Effect.map((built) => ({ plan: built, artifacts: new Map() }))),
                }),
              )
            : scratch;
          const { handle } = yield* acquireConfig(
            {
              name: "prepared",
              config:
                at === "built plan swap"
                  ? configWire
                  : {
                      ...configWire,
                      services: { web: { ...configWire.services.web, mounts: [`${external}:/external`] } },
                    },
              sourceRoot: f.sourceRoot,
            },
            {
              ...noMountAuthority,
              sourceRoots: [AbsolutePath.make(f.root)],
              allowAbsoluteMounts:
                at === "independent mount and project grants" ||
                at === "mount grant without project approval",
              mountRoots: at === "source only" || at === "built plan swap" ? [] : [f.sourceRoot],
            },
          );
          return handle;
        }).pipe(
          Effect.provideService(HostExecutionDefaults, { cwd: f.sourceRoot, env: {}, platform: "linux" }),
          Effect.scoped,
          Effect.provide(invocation),
          Effect.provide(
            at === "independent mount and project grants"
              ? projectApprovalLayer(undefined, ({ items }) =>
                  Effect.succeed(items.every(({ kind }) => kind === "bind-mount")),
                )
              : Layer.empty,
          ),
          Effect.provide(f.dependencies),
        ),
      );
      if (at === "independent mount and project grants") {
        expect(exit._tag).toBe("Success");
        expect(f.applied).toHaveLength(1);
        expect(f.applied[0]?.services[ServiceName.make("web")]?.mounts).toContainEqual(
          expect.objectContaining({
            type: "bind",
            source: external,
            target: "/external",
          }),
        );
        expect(f.destroyed).toHaveLength(1);
      } else if (at === "mount grant without project approval") {
        expect(failureOf(exit)).toMatchObject({
          _tag: "ScratchAppError",
          cause: { _tag: "HostApprovalRequiredError" },
        });
        expect(f.applied).toHaveLength(0);
      } else {
        expect(failureOf(exit)).toMatchObject({
          _tag: "ScratchAppError",
          operation: "acquire",
          message: expect.stringContaining("mount"),
        });
        expect(f.applied).toHaveLength(0);
        expect(f.nativeCalls).toEqual([]);
      }
      expect(f.entries.size).toBe(0);
      const scratchDir = join(f.root, "scratch");
      // The lifecycle lock may keep its own directory, but no instance directory survives.
      expect((await readdir(scratchDir)).filter((name) => name.startsWith("scratch-prepared-"))).toEqual([]);
      expect(await readFile(external, "utf8")).toBe("source survives");
    },
    { planner },
  );
});

test.each([
  "admitted",
  "missing read-only overlay",
  "replace managed app bind",
  "mount roots without destination",
  "different destination",
  "no absolute mount permission",
  "no mount root",
  "occupied workdir",
  "no workdir",
  "another writable bind",
  "built plan swap",
  "build mutates workdir in place",
  "build mutates bind in place",
  "build assigns app role to read-only overlay",
  "build enables host creation for read-only overlay",
  "prepare replaces destination",
] as const)("config workspace binding: %s", async (mode) => {
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      const cwd = join(f.root, "invocation");
      const workspace = AbsolutePath.make(join(f.root, "destination"));
      const other = AbsolutePath.make(join(f.root, "other-destination"));
      const original = join(f.root, "original-destination");
      const sourceFile = join(f.sourceRoot, "keep.txt");
      const overlay = mode === "missing read-only overlay" ? join(f.sourceRoot, "missing") : sourceFile;
      await Promise.all([mkdir(cwd), mkdir(workspace), mkdir(other)]);
      await writeFile(join(workspace, "keep.txt"), "destination survives");
      const managedReplacement = mode === "replace managed app bind";
      const admitted = mode === "admitted" || managedReplacement || mode === "missing read-only overlay";
      const workdir = managedReplacement ? "/app" : "/workdir";
      let prepares = 0;
      let builds = 0;
      const swap =
        mode === "built plan swap" ||
        mode === "build mutates workdir in place" ||
        mode === "build mutates bind in place" ||
        mode === "build assigns app role to read-only overlay" ||
        mode === "build enables host creation for read-only overlay";
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const grant = yield* pinScratchConfigWorkspace(workspace);
          const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
          const runtime = scratchRuntime.pipe(
            Effect.provideService(DataMover, { ...mover, transfer: () => Effect.die("Unexpected transfer") }),
          );
          const { acquireConfig } = yield* swap
            ? runtime.pipe(
                Effect.provideService(BuildOrchestrator, {
                  buildApp: () => Effect.die("Unexpected buildApp"),
                  build: (plan) =>
                    Effect.sync(() => {
                      builds++;
                      const name = ServiceName.make("web");
                      const web = plan.services[name];
                      const bind = web?.mounts.find(
                        (mount) => mount.type === "bind" && mount.source === grant.root,
                      );
                      if (web === undefined || bind === undefined)
                        throw new Error("Expected the admitted workspace");
                      if (mode === "build mutates workdir in place") {
                        Object.assign(web, { workingDirectory: PortablePath.make("/not-the-workdir") });
                        return plan;
                      }
                      if (mode === "build mutates bind in place") {
                        Object.assign(bind, { source: other });
                        return plan;
                      }
                      if (
                        mode === "build assigns app role to read-only overlay" ||
                        mode === "build enables host creation for read-only overlay"
                      ) {
                        const readOnlyOverlay = web.mounts.find((mount) => mount.target === "/overlay");
                        if (readOnlyOverlay === undefined) throw new Error("Expected a read-only overlay");
                        Object.assign(
                          readOnlyOverlay,
                          mode === "build assigns app role to read-only overlay"
                            ? { role: "app" }
                            : { createHostPath: true },
                        );
                        return plan;
                      }
                      return {
                        ...plan,
                        services: {
                          ...plan.services,
                          [name]: {
                            ...web,
                            mounts: web.mounts.map((mount) =>
                              mount === bind ? { ...mount, source: other } : mount,
                            ),
                          },
                        },
                      };
                    }).pipe(Effect.map((built) => ({ plan: built, artifacts: new Map() }))),
                }),
              )
            : runtime;
          const { handle, target } = yield* acquireConfig(
            {
              name: "workspace",
              sourceRoot: f.sourceRoot,
              workspace: mode === "different destination" ? other : workspace,
              config: {
                ...configWire,
                services: {
                  web: {
                    ...configWire.services.web,
                    ...(mode === "no workdir" ? {} : { working_dir: workdir }),
                    mounts: [
                      mode === "occupied workdir"
                        ? `${overlay}:/workdir:ro`
                        : mode === "another writable bind"
                          ? `${overlay}:/overlay`
                          : `${overlay}:/overlay:ro`,
                    ],
                  },
                },
              },
            },
            {
              ...noMountAuthority,
              sourceRoots: [f.sourceRoot, workspace, other],
              mountRoots: mode === "no mount root" ? [f.sourceRoot] : [f.sourceRoot, workspace, other],
              allowAbsoluteMounts: mode !== "no absolute mount permission",
              ...(mode === "mount roots without destination" ? {} : { workspace: grant }),
            },
          );
          expect(target.root).not.toBe(grant.root);
          expect(provenanceOf(target.landofile)?.appRoot).toBe(target.root);
          expect(existsSync(join(target.root, "keep.txt"))).toBe(false);
          expect(existsSync(join(target.root, ".lando.yml"))).toBe(false);
          const mounts = f.applied[0]?.services[ServiceName.make("web")]?.mounts ?? [];
          expect(mounts.filter((mount) => mount.target === workdir)).toHaveLength(1);
          expect(mounts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "bind",
                source: grant.root,
                target: workdir,
                readOnly: false,
              }),
              expect.objectContaining({ type: "bind", source: overlay, target: "/overlay", readOnly: true }),
            ]),
          );
          const applied = f.applied[0];
          const service = applied?.services[ServiceName.make("web")];
          if (applied === undefined || service === undefined) throw new Error("Expected the applied plan");
          const lowered = Result.getOrThrow(containerHostConfigFragment(applied, service));
          expect(lowered.Mounts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                Target: workdir,
                ReadOnly: false,
                BindOptions: { CreateMountpoint: false },
              }),
              expect.objectContaining({
                Source: overlay,
                Target: "/overlay",
                ReadOnly: true,
                BindOptions: { CreateMountpoint: false },
              }),
            ]),
          );
          return handle;
        }).pipe(
          Effect.provideService(HostMountPoints, {
            prepare: () =>
              Effect.sync(() => {
                prepares++;
                if (mode !== "prepare replaces destination") return;
                renameSync(workspace, original);
                mkdirSync(workspace);
              }),
          }),
          Effect.provideService(HostExecutionDefaults, { cwd, env: {}, platform: "linux" }),
          Effect.provideService(RuntimeCwd, AbsolutePath.make(cwd)),
          Effect.scoped,
          Effect.provide(invocation),
          Effect.provide(
            admitted || swap || mode === "prepare replaces destination"
              ? projectApprovalLayer(undefined, ({ items }) =>
                  Effect.succeed(items.every(({ kind }) => kind === "bind-mount")),
                )
              : Layer.empty,
          ),
          Effect.provide(f.dependencies),
        ),
      );
      if (admitted) {
        if (exit._tag === "Failure") throw new Error(Cause.pretty(exit.cause));
        expect(f.applied).toHaveLength(1);
        expect(f.destroyed).toEqual([exit.value.id]);
        expect(existsSync(exit.value.app.root)).toBe(false);
      } else {
        const error = failureOf(exit);
        expect(error).toMatchObject({
          _tag: "ScratchAppError",
          operation: mode === "prepare replaces destination" ? "start" : "acquire",
        });
        if (mode === "prepare replaces destination")
          expect(error).toMatchObject({
            cause: { _tag: "ScratchAppError", message: expect.stringContaining("changed") },
          });
        expect(f.applied).toEqual([]);
      }
      expect(prepares).toBe(admitted || mode === "prepare replaces destination" ? 1 : 0);
      expect(builds).toBe(swap ? 1 : 0);
      expect(f.entries.size).toBe(0);
      const scratchDir = join(f.root, "scratch");
      const entries = existsSync(scratchDir) ? await readdir(scratchDir) : [];
      expect(entries.some((name) => name.startsWith("scratch-workspace-"))).toBe(false);
      expect(
        await readFile(
          join(mode === "prepare replaces destination" ? original : workspace, "keep.txt"),
          "utf8",
        ),
      ).toBe("destination survives");
      expect(await readdir(cwd)).toEqual([]);
      expect(await readFile(sourceFile, "utf8")).toBe("source survives");
      if (mode === "missing read-only overlay") expect(existsSync(overlay)).toBe(false);
    },
    { planner },
  );
});

test("a modeled partial config copy is reaped without provider apply, teardown, or elevation", async () => {
  await withStartupFixture(
    {},
    async (f) => {
      let copiedRoot: string | undefined;
      let privilegeRequests = 0;
      const denyPrivilege = () =>
        Effect.sync(() => privilegeRequests++).pipe(Effect.andThen(Effect.die("Unexpected privilege use")));
      const privilege = makeTestPrivilegeService({ open: denyPrivilege, elevate: denyPrivilege });
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
          const { acquireConfig } = yield* scratchRuntime.pipe(
            Effect.provideService(DataMover, {
              ...mover,
              transfer: ({ to }) =>
                Effect.gen(function* () {
                  if (to._tag !== "hostPath") return yield* Effect.die("Expected a managed host path");
                  expect(dirname(dirname(to.path))).toBe(join(f.root, "scratch"));
                  yield* Effect.promise(() => writeFile(join(to.path, "partial.txt"), "copied"));
                  copiedRoot = to.path;
                  return yield* new DataTransferError({
                    message: "fixture copy interrupted after writing",
                    remediation: "Retry the fixture copy.",
                  });
                }),
            }),
          );
          yield* acquireConfig(
            { name: "partial", config: configWire, sourceRoot: f.sourceRoot },
            { ...noMountAuthority, sourceRoots: [f.sourceRoot] },
          );
        }).pipe(
          Effect.scoped,
          Effect.provideService(PrivilegeService, privilege),
          Effect.provide(invocation),
          Effect.provide(f.dependencies),
        ),
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: "ScratchAppError",
        operation: "materialize",
        cause: { _tag: "DataTransferError", message: "fixture copy interrupted after writing" },
      });
      if (copiedRoot === undefined) throw new Error("The copy did not write its marker");
      expect(existsSync(dirname(copiedRoot))).toBe(false);
      expect(privilegeRequests).toBe(0);
      expect(f.entries.size).toBe(0);
      expect(f.applied).toEqual([]);
      expect(f.destroyed).toEqual([]);
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
      expect(existsSync(join(f.sourceRoot, "partial.txt"))).toBe(false);
    },
    { planner },
  );
});

test("config copy revalidates a pinned source after pre-transfer subscribers", async () => {
  let replaceSource: (() => void) | undefined;
  let replacements = 0;
  await withStartupFixture(
    { inspect: running },
    async (f) => {
      const original = join(f.root, "original");
      replaceSource = () => {
        renameSync(f.sourceRoot, original);
        mkdirSync(f.sourceRoot);
        writeFileSync(join(f.sourceRoot, "keep.txt"), "replacement");
        replacements++;
      };
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const mover = Context.get(yield* Layer.build(configMover(f)), DataMover);
          const { acquireConfig } = yield* scratchRuntime.pipe(Effect.provideService(DataMover, mover));
          yield* acquireConfig(
            { name: "prepared", config: configWire, sourceRoot: f.sourceRoot },
            { ...noMountAuthority, sourceRoots: [f.sourceRoot] },
          );
        }).pipe(
          Effect.provideService(HostExecutionDefaults, { cwd: f.root, env: {}, platform: "linux" }),
          Effect.scoped,
          Effect.provide(invocation),
          Effect.provide(f.dependencies),
        ),
      );
      expect(replacements).toBe(1);
      expect(failureOf(exit)).toMatchObject({
        _tag: "ScratchAppError",
        operation: "acquire",
        message: expect.stringContaining("changed"),
      });
      expect(f.applied).toEqual([]);
      expect(f.destroyed).toEqual([]);
      expect(f.entries.size).toBe(0);
      expect(
        (await readdir(join(f.root, "scratch"))).filter((name) => name.startsWith("scratch-prepared-")),
      ).toEqual([]);
      expect(await readFile(join(original, "keep.txt"), "utf8")).toBe("source survives");
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("replacement");
    },
    {
      planner,
      onEvent: (event) => {
        if (event._tag === "pre-data-transfer" && replacements === 0) replaceSource?.();
      },
    },
  );
});
