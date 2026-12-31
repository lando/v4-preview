import { expect, expectTypeOf, onTestFinished, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime, openLandoRuntime } from "@lando/core";
import { BootstrapLevel } from "@lando/core/schema";
import {
  AppPlanner,
  EventService,
  GlobalAppService,
  LandofileService,
  PluginRegistry,
  PrivilegeService,
  ProcessRunner,
  type ProcessSpawnOptions,
  RouterService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  type ScratchAcquireInput,
  ScratchAppService,
  ShellRunner,
} from "@lando/core/services";
import { makeTestPrivilegeService } from "@lando/sdk/test";
import { Context, Effect, Layer, Option, type Scope, Stream } from "effect";

class CallerDependency extends Context.Service<CallerDependency, string>()("@test/CallerDependency") {}

const scratchInput = { source: { kind: "fork" }, detached: false } satisfies ScratchAcquireInput;
const hostBootstrapLevels = BootstrapLevel.literals.filter((level) => level !== "none");

const isolatedOptions = async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "lando-host-execution-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return {
    cwd,
    config: { userDataRoot: join(cwd, "data"), userCacheRoot: join(cwd, "cache") },
    configSources: { user: false, env: false },
  };
};

test("the none runtime does not install process or shell services by default", async () => {
  const options = await isolatedOptions();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* openLandoRuntime({ ...options, bootstrap: "none" });
        expect(yield* runtime.run(Effect.serviceOption(ScratchAppService))).toEqual(Option.none());
        expect(yield* runtime.run(Effect.serviceOption(ProcessRunner))).toEqual(Option.none());
        expect(yield* runtime.run(Effect.serviceOption(ShellRunner))).toEqual(Option.none());
      }),
    ),
  );
});

test.each(hostBootstrapLevels)(
  "the public %s runtime dispatches argv and shell through its one injected process runner",
  async (level) => {
    const options = await isolatedOptions();
    const { cwd } = options;
    let privilegeCalls = 0;
    const rejectPrivilege = () =>
      Effect.sync(() => {
        privilegeCalls++;
        throw new Error("Unexpected privilege request during host dispatch");
      });
    const privilege = makeTestPrivilegeService({ open: rejectPrivilege, elevate: rejectPrivilege });
    const nativeSpawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("Unexpected native spawn in a fake-runner test");
    });
    const rejectNetwork = () => {
      throw new Error("Unexpected network call in a fake-runner test");
    };
    const network = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(rejectNetwork, { preconnect: rejectNetwork }),
    );
    const sockets = spyOn(Bun, "connect").mockImplementation(() => {
      throw new Error("Unexpected native socket in a fake-runner test");
    });
    const calls: ProcessSpawnOptions[] = [];
    let runnerAcquisitions = 0;
    let runnerReleases = 0;
    const result = { exitCode: 0, stdout: "fake stdout", stderr: "fake stderr" };
    const runner = ProcessRunner.of({
      run: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return result;
        }),
      stream: () => Stream.die("Unexpected stream call"),
      streamWithExit: () => Stream.die("Unexpected streamWithExit call"),
    });
    const processLayer = Layer.effect(
      ProcessRunner,
      Effect.acquireRelease(
        Effect.sync(() => {
          runnerAcquisitions++;
          return runner;
        }),
        () => Effect.sync(() => void runnerReleases++),
      ),
    );
    onTestFinished(() => {
      sockets.mockRestore();
      network.mockRestore();
      nativeSpawn.mockRestore();
    });

    const values = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* openLandoRuntime({
            bootstrap: level,
            ...options,
            plugins: { layers: [processLayer, Layer.succeed(PrivilegeService, privilege)] },
          });
          if (level !== "scratch") {
            expect(yield* runtime.run(Effect.serviceOption(ScratchAppService))).toEqual(Option.none());
          }
          if (level === "minimal") {
            const history = yield* runtime.run(EventService.use((events) => events.subscribeWithHistory()));
            expect(history.history.map((event) => event._tag)).toEqual([
              "pre-bootstrap-minimal",
              "post-bootstrap-minimal",
              "post-bootstrap",
              "ready",
            ]);
            const unrelated = yield* runtime.run(
              Effect.all([
                Effect.serviceOption(PluginRegistry),
                Effect.serviceOption(LandofileService),
                Effect.serviceOption(AppPlanner),
                Effect.serviceOption(RuntimeProviderRegistry),
                Effect.serviceOption(RouterService),
                Effect.serviceOption(GlobalAppService),
              ]),
            );
            expect(unrelated.every((service) => service._tag === "None")).toBe(true);
          }
          expect(calls).toHaveLength(0);
          expect({ runnerAcquisitions, runnerReleases }).toEqual({
            runnerAcquisitions: 1,
            runnerReleases: 0,
          });
          return yield* runtime.run(
            Effect.gen(function* () {
              const capturedCwd = yield* RuntimeCwd;
              return [
                yield* ProcessRunner.use((runner) =>
                  runner.run({ cmd: "fake-argv-probe", args: ["one argument"], cwd: capturedCwd }),
                ),
                yield* ShellRunner.use((shell) =>
                  shell.exec("fake-shell-probe | fake-shell-filter", { capture: true }),
                ),
              ];
            }),
          );
        }),
      ),
    );

    expect(values).toEqual([result, result]);
    expect({ runnerAcquisitions, runnerReleases }).toEqual({ runnerAcquisitions: 1, runnerReleases: 1 });
    expect(calls).toMatchObject([
      { cmd: "fake-argv-probe", args: ["one argument"], cwd },
      { cmd: process.execPath, cwd },
    ]);
    expect(calls[1]?.args.slice(-2)).toEqual(["exec", "fake-shell-probe | fake-shell-filter"]);
    expect(privilegeCalls).toBe(0);
    expect(nativeSpawn).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(sockets).not.toHaveBeenCalled();
  },
);

test("minimal refuses app and scratch work before calling injected discovery or elevation services", async () => {
  const isolated = await isolatedOptions();
  const calls: string[] = [];
  const reject = (name: string) =>
    Effect.sync(() => {
      calls.push(name);
      throw new Error(`Unexpected ${name}`);
    });
  const plugins = {
    layers: [
      Layer.effectDiscard(Effect.sync(() => void calls.push("host layer"))),
      Layer.succeed(LandofileService, { discover: reject("discovery") }),
      Layer.succeed(
        PrivilegeService,
        makeTestPrivilegeService({ open: () => reject("privilege"), elevate: () => reject("elevation") }),
      ),
    ],
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const options = { ...isolated, bootstrap: "minimal", plugins } as const;
        const openFailure = yield* Effect.flip(openLandoRuntime({ ...options, scratch: scratchInput }));
        expect(openFailure).toMatchObject({
          _tag: "LandoRuntimeBootstrapError",
          remediation: expect.stringContaining('bootstrap: "scratch"'),
        });
        expect(calls).toEqual([]);

        const runtime = yield* openLandoRuntime(options);
        const appFailure = yield* Effect.flip(runtime.app({ id: "synthetic-project" }));
        expect(appFailure).toMatchObject({
          _tag: "AppResolveError",
          remediation: expect.stringContaining('bootstrap: "app"'),
        });
        const scratchFailure = yield* Effect.flip(runtime.scratch(scratchInput));
        expect(scratchFailure).toMatchObject({
          _tag: "ScratchAppError",
          operation: "acquire",
          remediation: expect.stringContaining('bootstrap: "scratch"'),
        });
        expect(calls).toEqual(["host layer"]);
      }),
    ),
  );
});

test.each(hostBootstrapLevels)(
  "the %s runtime preserves an explicit shell override alongside a process override",
  async (level) => {
    const options = await isolatedOptions();
    const shell = ShellRunner.of({
      exec: () => Effect.succeed({ exitCode: 0, stdout: "custom shell", stderr: "" }),
      run: () => Effect.die("Unexpected run call"),
      runScript: () => Effect.die("Unexpected script call"),
      interactive: () => Effect.die("Unexpected interactive call"),
    });
    const runner = ProcessRunner.of({
      run: () => Effect.die("Unexpected run call"),
      stream: () => Stream.die("Unexpected stream call"),
      streamWithExit: () => Stream.die("Unexpected streamWithExit call"),
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* openLandoRuntime({
            bootstrap: level,
            ...options,
            plugins: { layers: [Layer.succeed(ShellRunner, shell), Layer.succeed(ProcessRunner, runner)] },
          });
          expect(yield* runtime.run(ShellRunner)).toBe(shell);
          expect(yield* runtime.run(ProcessRunner)).toBe(runner);
        }),
      ),
    );
  },
);

// These type assertions compile without building the layers.
function* checkRequirements(
  mixed: "minimal" | "scratch",
  appOrScratch: "app" | "scratch",
  maybeMinimal: { readonly bootstrap?: "minimal" },
  maybeScratch: { readonly bootstrap?: "scratch" },
  anyTier: BootstrapLevel,
  unvalidated: unknown,
) {
  const work = Effect.gen(function* () {
    yield* ProcessRunner;
    yield* ShellRunner;
    yield* RuntimeCwd;
    yield* ScratchAppService;
    yield* RouterService;
    yield* Effect.scope;
    yield* CallerDependency;
    return yield* Effect.fail({ _tag: "CallerFailure" } as const);
  }).pipe(Effect.as("typed value" as const));
  const defaults = (yield* openLandoRuntime({})).run(work);
  const app = (yield* openLandoRuntime({ bootstrap: "app" })).run(work);
  const minimal = (yield* openLandoRuntime({ bootstrap: "minimal" })).run(work);
  const scratch = (yield* openLandoRuntime({ bootstrap: "scratch" })).run(work);
  const union = (yield* openLandoRuntime({ bootstrap: mixed })).run(work);
  const appUnion = (yield* openLandoRuntime({ bootstrap: appOrScratch })).run(work);
  const optional = (yield* openLandoRuntime(maybeMinimal)).run(work);
  const optionalScratch = (yield* openLandoRuntime(maybeScratch)).run(work);
  const broad = (yield* openLandoRuntime({ bootstrap: anyTier })).run(work);

  type Needs<Run> = Effect.Services<Run>;
  expectTypeOf<Needs<typeof defaults>>().toEqualTypeOf<Scope.Scope | CallerDependency>();
  expectTypeOf<Needs<typeof minimal>>().toEqualTypeOf<
    ScratchAppService | RouterService | Scope.Scope | CallerDependency
  >();
  expectTypeOf<Needs<typeof scratch>>().toEqualTypeOf<Needs<typeof defaults>>();
  expectTypeOf<Needs<typeof union>>().toEqualTypeOf<Needs<typeof minimal>>();
  expectTypeOf<Needs<typeof app>>().toEqualTypeOf<ScratchAppService | Scope.Scope | CallerDependency>();
  expectTypeOf<Needs<typeof appUnion>>().toEqualTypeOf<Needs<typeof app>>();
  expectTypeOf<Needs<typeof optional>>().toEqualTypeOf<Needs<typeof minimal>>();
  expectTypeOf<Needs<typeof optionalScratch>>().toEqualTypeOf<Needs<typeof scratch>>();
  expectTypeOf<Needs<typeof broad>>().toEqualTypeOf<Needs<typeof minimal> | ProcessRunner | ShellRunner>();
  expectTypeOf<Effect.Success<typeof minimal>>().toEqualTypeOf<"typed value">();
  expectTypeOf<Effect.Error<typeof minimal>>().toEqualTypeOf<{ readonly _tag: "CallerFailure" }>();

  const layerDefault = work.pipe(Effect.provide(makeLandoRuntime({})));
  const layerMinimal = work.pipe(Effect.provide(makeLandoRuntime({ bootstrap: "minimal" })));
  const layerScratch = work.pipe(Effect.provide(makeLandoRuntime({ bootstrap: "scratch" })));
  const layerUnion = work.pipe(Effect.provide(makeLandoRuntime({ bootstrap: mixed })));
  const layerAppUnion = work.pipe(Effect.provide(makeLandoRuntime({ bootstrap: appOrScratch })));
  const layerOptional = work.pipe(Effect.provide(makeLandoRuntime(maybeMinimal)));
  const layerOptionalScratch = work.pipe(Effect.provide(makeLandoRuntime(maybeScratch)));
  const layerBroad = work.pipe(Effect.provide(makeLandoRuntime({ bootstrap: anyTier })));
  const layerUnknown = work.pipe(Effect.provide(makeLandoRuntime(unvalidated)));

  expectTypeOf<Effect.Services<typeof layerDefault>>().toEqualTypeOf<Needs<typeof app>>();
  expectTypeOf<Effect.Services<typeof layerMinimal>>().toEqualTypeOf<Needs<typeof minimal>>();
  expectTypeOf<Effect.Services<typeof layerScratch>>().toEqualTypeOf<Needs<typeof scratch>>();
  expectTypeOf<Effect.Services<typeof layerUnion>>().toEqualTypeOf<Needs<typeof union>>();
  expectTypeOf<Effect.Services<typeof layerAppUnion>>().toEqualTypeOf<Needs<typeof appUnion>>();
  expectTypeOf<Effect.Services<typeof layerOptional>>().toEqualTypeOf<Needs<typeof optional>>();
  expectTypeOf<Effect.Services<typeof layerOptionalScratch>>().toEqualTypeOf<Needs<typeof app>>();
  expectTypeOf<Effect.Services<typeof layerBroad>>().toEqualTypeOf<Needs<typeof broad>>();
  expectTypeOf<Effect.Services<typeof layerUnknown>>().toEqualTypeOf<Effect.Services<typeof work>>();
}

test("both public factories discharge only the services guaranteed by the selected tier", () => {
  expectTypeOf(checkRequirements).toBeFunction();
});
