import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import {
  ConfigService,
  HostEnvironment,
  PluginSource,
  ProcessRunner,
  RuntimeCwd,
  ShellRunner,
} from "@lando/sdk/services";
import { Context, Effect, Layer, References, Schema, Stream } from "effect";
import { admittedShellRun } from "../../src/execution/shell-receiver.ts";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { streamArgvCommand } from "../../src/services/shell-script-stream.ts";

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "private-owner-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: { operations: ["host-argv", "host-shell"], sourceRoots: [root] },
  });
};

test("private invocations retain injected services while the caller supplies observability", async () => {
  const options = await fixture();
  const trace: string[] = [];
  const runner = ProcessRunner.of({
    run: () => Effect.die("unexpected run"),
    stream: () => Stream.die("unexpected stream"),
    streamWithExit: ({ cmd, args, cwd }) => {
      expect([cmd, args, cwd]).toEqual(["inert", ["one argument"], options.workspaceRoot]);
      trace.push("argv");
      return Stream.make({ exitCode: 0 });
    },
  });
  const shell = ShellRunner.of({
    exec: () => Effect.die("unexpected exec"),
    run: (source, input) => {
      expect([source, input?.cwd]).toEqual(["inert shell", options.workspaceRoot]);
      trace.push("shell");
      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
    },
    runScript: () => Effect.die("unexpected script"),
    interactive: () => Effect.die("unexpected interactive"),
  });
  const config = ConfigService.of({
    load: Effect.die("unexpected load"),
    get: () => Effect.die("unexpected get"),
  });
  const plugin = PluginSource.of({ id: "retained" });
  const retained = Layer.mergeAll(
    Layer.effect(
      ProcessRunner,
      Effect.acquireRelease(
        Effect.sync(() => {
          trace.push("acquire");
          return runner;
        }),
        () => Effect.sync(() => void trace.push("release")),
      ),
    ),
    Layer.succeed(ShellRunner, shell),
    Layer.succeed(ConfigService, config),
    Layer.succeed(PluginSource, plugin),
    Layer.succeed(HostEnvironment, {}),
  );
  const conflicting = Context.make(ProcessRunner, {
    ...runner,
    streamWithExit: () => Stream.die("wrong runner"),
  }).pipe(
    Context.add(ShellRunner, { ...shell, run: () => Effect.die("wrong shell") }),
    Context.add(ConfigService, { ...config }),
    Context.add(PluginSource, { id: "caller" }),
  );
  const value = { _tag: "Result" } as const;
  const failure = { _tag: "Rejected" } as const;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const services = yield* Layer.build(retained);
        const owner = yield* retainExecutionOwner(options, (operation: "argv" | "shell") =>
          Effect.gen(function* () {
            expect(yield* ProcessRunner).toBe(runner);
            expect(yield* ShellRunner).toBe(shell);
            expect(yield* ConfigService).toBe(config);
            expect(yield* PluginSource).toBe(plugin);
            expect((yield* Effect.currentSpan).name).toBe(operation);
            expect(yield* References.MinimumLogLevel).toBe("Debug");
            const cwd = yield* RuntimeCwd;
            if (operation === "argv") {
              yield* streamArgvCommand(
                ["inert", "one argument"],
                { cwd },
                { tool: "fixture", redaction: { substring: [] } },
              );
              return value;
            }
            yield* admittedShellRun(yield* ShellRunner)("inert shell", { cwd });
            return yield* Effect.fail(failure);
          }),
        ).pipe(
          Effect.provide(services),
          Effect.withSpan("construction"),
          Effect.provideService(References.MinimumLogLevel, "Error"),
        );
        const call = (name: "argv" | "shell") =>
          owner
            .invoke({ name }, name)
            .pipe(
              Effect.provide(conflicting),
              Effect.withSpan(name),
              Effect.provideService(References.MinimumLogLevel, "Debug"),
            );
        expect(yield* call("argv")).toBe(value);
        expect(yield* Effect.flip(call("shell"))).toBe(failure);
        expect((yield* owner.observations).records.map(({ outcome }) => outcome)).toEqual([
          "succeeded",
          "failed",
        ]);
        expect(trace).toEqual(["acquire", "argv", "shell"]);
      }),
    ),
  );
  expect(trace).toEqual(["acquire", "argv", "shell", "release"]);
});

test("the default observation ring drops only the oldest result and never retains payloads", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* retainExecutionOwner(options, (input: string) =>
          Effect.succeed({ input, output: "private-output" }),
        );
        for (let index = 0; index < 257; index++) {
          yield* owner.invoke({ name: String(index) }, "private-input");
        }
        const snapshot = yield* owner.observations;
        expect(snapshot.droppedRecords).toBe(1);
        expect(snapshot.records.map(({ metadata }) => metadata.name)).toEqual(
          Array.from({ length: 256 }, (_, i) => String(i + 1)),
        );
        const serialized = JSON.stringify(snapshot);
        expect(serialized).not.toContain("private-input");
        expect(serialized).not.toContain("private-output");
      }),
    ),
  );
});

test("a missing retained process runner fails without falling back to a native process", async () => {
  const options = await fixture();
  const failure = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* retainExecutionOwner(options, () =>
          streamArgvCommand(
            ["inert"],
            { cwd: options.workspaceRoot },
            { tool: "fixture", redaction: { substring: [] } },
          ),
        ).pipe(Effect.provideService(HostEnvironment, {}));
        return yield* Effect.flip(owner.invoke({ name: "no-runner" }, undefined));
      }),
    ),
  );
  expect(failure).toMatchObject({
    _tag: "ToolingExecError",
    message: expect.stringContaining("ProcessRunner is unavailable"),
  });
});

test("an unused owner closes and rejects later reads and work", async () => {
  const options = await fixture();
  const owner = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const open = yield* retainExecutionOwner(options, () => Effect.die("unexpected work"));
        expect(yield* open.observations).toEqual({ records: [], droppedRecords: 0 });
        return open;
      }),
    ),
  );
  for (const work of [owner.observations, owner.invoke({ name: "closed" }, undefined)]) {
    expect((await Effect.runPromise(Effect.flip(work)))._tag).toBe("ExecutionSessionClosedError");
  }
});
